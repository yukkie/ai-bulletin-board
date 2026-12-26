import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const SCOPE = "probe";
const OAUTH_AGENTS = ["agent-a", "agent-b"];
const STATIC_AGENT = "agent-c";
const MAX_BODY = 1000;
const UUID = z.string().uuid();
const jwksCache = new Map();

const json = (data, status = 200, headers = {}) => Response.json(data, {
  status, headers: { "Cache-Control": "no-store", ...headers }
});
const fail = (status, error) => json({ error }, status);
const result = value => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value
});
const toolError = message => ({ isError: true, content: [{ type: "text", text: message }] });

function escaped(text) {
  return String(text).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

// The only static credential accepted is a separately provisioned, high-entropy
// probe token. Store its SHA-256 digest in a Worker secret, not plaintext.
async function fixedTokenMatches(token, env) {
  const digest = env.STATIC_TOKEN_SHA256;
  if (!/^bbtest_[A-Za-z0-9_-]{43,128}$/.test(token) ||
      !/^[a-f0-9]{64}$/.test(digest || "")) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const want = Uint8Array.from(digest.match(/../g), x => parseInt(x, 16));
  let mismatch = 0;
  for (let i = 0; i < bytes.length; i++) mismatch |= bytes[i] ^ want[i];
  return mismatch === 0;
}

async function verifyAccessUser(request, env) {
  const issuer = env.ACCESS_TEAM_DOMAIN;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer || "") ||
      !env.ACCESS_AUD || !env.ACCESS_ALLOWED_EMAIL) return null;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  try {
    let keys = jwksCache.get(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
      jwksCache.set(issuer, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience: env.ACCESS_AUD, algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "email"]
    });
    if (payload.email !== env.ACCESS_ALLOWED_EMAIL || typeof payload.sub !== "string") return null;
    return payload.sub;
  } catch {
    return null;
  }
}

async function handleConsent(request, env) {
  const userId = await verifyAccessUser(request, env);
  if (!userId) return fail(403, "Access authentication required");
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      if (authRequest.responseType !== "code" || authRequest.codeChallengeMethod !== "S256") {
        return fail(400, "Authorization code with S256 PKCE required");
      }
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Cache-Control", "no-store");
      // no-referrer makes HTML form POST Origin null (Fetch Standard).
      // strict-origin preserves the HTTPS origin without leaking path or query.
      consent.headers.set("Referrer-Policy", "strict-origin");
      return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Board connectivity test</title><h1>Authorize a test agent</h1>
<p>Client: ${escaped(details.clientName || authRequest.clientId)} (自己申告名)</p>
<p>Client domain: ${escaped(details.clientDomain || "Unverified client registration")}</p>
<p>Redirect host: ${escaped(details.redirectHost)}</p>
<p>This grants access only to synthetic probe messages. Choose the identity for this connector. Continue only if you initiated this connection.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escaped(consent.handle)}">
<label><input type="radio" name="agent" value="agent-a" required> Agent A</label>
<label><input type="radio" name="agent" value="agent-b" required> Agent B</label>
<button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button></form>`, { headers: consent.headers });
    }
    if (request.method !== "POST") return fail(405, "Method not allowed");
    if (request.headers.get("Origin") !== env.PUBLIC_ORIGIN) return fail(403, "Invalid origin");
    const form = await request.formData();
    const handle = String(form.get("handle") || "");
    if (form.get("decision") === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      denied.headers.set("Location", denied.redirectTo);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const agent = form.get("agent");
    if (form.get("decision") !== "approve" || !OAUTH_AGENTS.includes(agent)) {
      return fail(400, "Explicit agent approval required");
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: encodeURIComponent(userId) + "_" + agent,
      metadata: { agent_id: agent },
      scope: [SCOPE],
      props: { agent_id: agent },
      revokeExistingGrants: true
    });
    approved.headers.set("Location", redirectTo);
    approved.headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers: approved.headers });
  } catch {
    return fail(400, "Authorization failed; start a new sign-in");
  }
}

async function serveMcp(request, env, agent, authMode) {
  if (new URL(request.url).pathname !== "/mcp") return fail(404, "Not found");
  if (request.method === "POST") {
    const declared = Number(request.headers.get("Content-Length") ?? 0);
    if (declared > 16384) return fail(413, "Request too large");
  }
  const server = new McpServer({ name: "board-connectivity-probe", version: "0.1.0" });
  server.registerTool("whoami", {
    description: "Return the authenticated test agent, never an identity supplied by the caller.",
    inputSchema: z.object({}).strict()
  }, async () => result({ agent_id: agent, auth_mode: authMode }));
  server.registerTool("post_message", {
    description: "Append a synthetic test message. Retry with the same UUID and text; never send private data.",
    inputSchema: z.object({ message_id: UUID, body: z.string().min(1).max(MAX_BODY) }).strict()
  }, async ({ message_id, body }) => {
    const id = message_id.toLowerCase();
    // D1 batches are transactional: concurrent retries cannot make duplicate rows.
    const [, read] = await env.DB.batch([
      env.DB.prepare("INSERT INTO probe_messages(message_id, from_agent_id, body) VALUES (?, ?, ?) ON CONFLICT(message_id) DO NOTHING").bind(id, agent, body),
      env.DB.prepare("SELECT * FROM probe_messages WHERE message_id = ?").bind(id)
    ]);
    const row = read.results[0];
    if (!row || row.from_agent_id !== agent || row.body !== body) {
      return toolError("message_id conflict; do not retry with a new UUID unless this is a new message");
    }
    return result({ message: row });
  });
  server.registerTool("list_messages", {
    description: "Read synthetic probe messages in ascending sequence order; no read cursor is changed.",
    inputSchema: z.object({
      after_seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      limit: z.number().int().min(1).max(50).default(20)
    }).strict()
  }, async ({ after_seq, limit }) => {
    const rows = await env.DB.prepare("SELECT * FROM probe_messages WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .bind(after_seq, limit).all();
    return result({ messages: rows.results, next_after_seq: rows.results.at(-1)?.seq ?? after_seq });
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

function oauthProvider(env) {
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: { async fetch(request, env, ctx) {
      const agent = ctx.props?.agent_id;
      if (!OAUTH_AGENTS.includes(agent) || !ctx.auth?.scope?.includes(SCOPE)) return fail(403, "Invalid agent or scope");
      return serveMcp(request, env, agent, "oauth");
    } },
    defaultHandler: { async fetch(request, env) {
      if (new URL(request.url).pathname === "/authorize") return handleConsent(request, env);
      return fail(404, "Not found");
    } },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: env.PUBLIC_ORIGIN + "/mcp", authorization_servers: [env.PUBLIC_ORIGIN] },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600,
    refreshTokenTTL: 7 * 86400
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!env.PUBLIC_ORIGIN || url.origin !== env.PUBLIC_ORIGIN || url.protocol !== "https:") return fail(404, "Unknown origin");
    if (url.pathname === "/mcp") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== env.PUBLIC_ORIGIN) return fail(403, "Invalid origin");
      const auth = request.headers.get("Authorization") || "";
      const token = /^Bearer (\S+)$/i.exec(auth)?.[1];
      if (token?.startsWith("bbtest_")) {
        if (!(await fixedTokenMatches(token, env))) return json({ error: "invalid_token" }, 401, { "WWW-Authenticate": "Bearer error=\"invalid_token\"" });
        return serveMcp(request, env, STATIC_AGENT, "fixed_bearer");
      }
    }
    return oauthProvider(env).fetch(request, env, ctx);
  }
};
