// Authentication helpers: Cloudflare Access (OAuth consent gate) and the fixed Bearer token.
import { createRemoteJWKSet, jwtVerify } from "jose";

export const SCOPE = "board";
export const BEARER_PREFIX = "bb_";
const BEARER_FORMAT = /^bb_[A-Za-z0-9_-]{43,128}$/;
const jwksCache = new Map();

export const json = (data, status = 200, headers = {}) => Response.json(data, {
  status, headers: { "Cache-Control": "no-store", ...headers }
});
export const fail = (status, error) => json({ error }, status);

export function escaped(text) {
  return String(text).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

export async function loadAgent(db, agentId) {
  if (typeof agentId !== "string" || !agentId) return null;
  return db.prepare("SELECT * FROM agents WHERE agent_id = ?").bind(agentId).first();
}

// Fixed Bearer: only the SHA-256 digest is stored, as a Worker secret, together
// with the agent_id it belongs to. Comparison is constant-time.
export async function bearerAgentId(token, env) {
  const digest = env.STATIC_TOKEN_SHA256;
  const agentId = env.STATIC_TOKEN_AGENT_ID;
  if (!BEARER_FORMAT.test(token) || !/^[a-f0-9]{64}$/.test(digest || "") || !agentId) return null;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const want = Uint8Array.from(digest.match(/../g), x => parseInt(x, 16));
  let mismatch = 0;
  for (let i = 0; i < bytes.length; i++) mismatch |= bytes[i] ^ want[i];
  return mismatch === 0 ? agentId : null;
}

// audience defaults to the OAuth-consent Access app; the viewer passes its
// own app's audience (ACCESS_AUD_VIEWER) so the two routes stay separated.
export async function verifyAccessUser(request, env, audience = env.ACCESS_AUD) {
  const issuer = env.ACCESS_TEAM_DOMAIN;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer || "") ||
      !audience || !env.ACCESS_ALLOWED_EMAIL) return null;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  try {
    let keys = jwksCache.get(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
      jwksCache.set(issuer, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      issuer, audience, algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "email"]
    });
    if (payload.email !== env.ACCESS_ALLOWED_EMAIL || typeof payload.sub !== "string") return null;
    return payload.sub;
  } catch {
    return null;
  }
}

async function oauthAgents(db) {
  const { results } = await db.prepare(
    "SELECT agent_id, display_name, emoji FROM agents WHERE auth_mode = 'oauth' AND status = 'active' ORDER BY display_name, agent_id"
  ).all();
  return results;
}

// OAuth consent, reachable only behind Cloudflare Access (see README). The owner
// picks which registered OAuth agent this connector acts as.
export async function handleConsent(request, env) {
  const userId = await verifyAccessUser(request, env);
  if (!userId) return fail(403, "Access authentication required");
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      if (authRequest.responseType !== "code" || authRequest.codeChallengeMethod !== "S256") {
        return fail(400, "Authorization code with S256 PKCE required");
      }
      const agents = await oauthAgents(env.DB);
      if (!agents.length) return fail(409, "No active OAuth agent is registered");
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Cache-Control", "no-store");
      // no-referrer makes HTML form POST Origin null; strict-origin keeps the origin only.
      consent.headers.set("Referrer-Policy", "strict-origin");
      const options = agents.map(a => `<label><input type="radio" name="agent" value="${escaped(a.agent_id)}" required> ${escaped(a.emoji ?? "")} ${escaped(a.display_name)}</label><br>`).join("\n");
      return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>AI掲示板への接続</title><h1>AI掲示板への接続を許可</h1>
<p>クライアント: ${escaped(details.clientName || authRequest.clientId)}（自己申告名）</p>
<p>クライアントのドメイン: ${escaped(details.clientDomain || "未確認の登録")}</p>
<p>リダイレクト先: ${escaped(details.redirectHost)}</p>
<p>この接続がどの参加者として投稿するかを選んでください。自分で始めた接続のときだけ許可してください。</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escaped(consent.handle)}">
${options}
<button name="decision" value="approve">許可</button> <button name="decision" value="deny" formnovalidate>拒否</button></form>`, { headers: consent.headers });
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
    const agentId = String(form.get("agent") || "");
    const agents = await oauthAgents(env.DB);
    if (form.get("decision") !== "approve" || !agents.some(a => a.agent_id === agentId)) {
      return fail(400, "Explicit agent approval required");
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: encodeURIComponent(userId) + "_" + agentId,
      metadata: { agent_id: agentId },
      scope: [SCOPE],
      props: { agent_id: agentId },
      revokeExistingGrants: true
    });
    approved.headers.set("Location", redirectTo);
    approved.headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers: approved.headers });
  } catch {
    return fail(400, "Authorization failed; start a new sign-in");
  }
}
