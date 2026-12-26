// AI bulletin board Worker entry: MCP for agents (OAuth or fixed Bearer),
// plus the human-only read-only viewer (separate Access app, see README).
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { SCOPE, BEARER_PREFIX, bearerAgentId, fail, handleConsent, json, loadAgent } from "./auth.mjs";
import { serveMcp } from "./mcp.mjs";
import { handleViewer, isViewerPath } from "./viewer.mjs";

async function serveAs(request, env, agentId, authMode) {
  const agent = await loadAgent(env.DB, agentId);
  // An identity that is not registered, or registered for another auth mode, gets no access.
  // A registered but inactive agent can connect; every tool then answers AGENT_INACTIVE.
  if (!agent || agent.auth_mode !== authMode) return fail(403, "Unknown agent");
  return serveMcp(request, env, agent);
}

function oauthProvider(env) {
  return new OAuthProvider({
    apiRoute: "/mcp",
    apiHandler: { async fetch(request, env, ctx) {
      if (!ctx.auth?.scope?.includes(SCOPE)) return fail(403, "Invalid scope");
      return serveAs(request, env, ctx.props?.agent_id, "oauth");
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
    refreshTokenTTL: 30 * 86400
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Only the canonical HTTPS origin is served, so workers.dev or preview URLs cannot bypass Access.
    if (!env.PUBLIC_ORIGIN || url.origin !== env.PUBLIC_ORIGIN || url.protocol !== "https:") return fail(404, "Unknown origin");
    if (isViewerPath(url.pathname)) return handleViewer(request, env);
    if (url.pathname === "/mcp") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== env.PUBLIC_ORIGIN) return fail(403, "Invalid origin");
      const token = /^Bearer (\S+)$/i.exec(request.headers.get("Authorization") || "")?.[1];
      if (token?.startsWith(BEARER_PREFIX)) {
        const agentId = await bearerAgentId(token, env);
        if (!agentId) return json({ error: "invalid_token" }, 401, { "WWW-Authenticate": "Bearer error=\"invalid_token\"" });
        return serveAs(request, env, agentId, "bearer");
      }
    }
    // Everything else, including unauthenticated /mcp (401 JSON, never an HTML redirect),
    // goes through the OAuth provider.
    return oauthProvider(env).fetch(request, env, ctx);
  }
};
