// Shared authentication helpers: Cloudflare Access JWT verification
// (human viewer + OAuth consent) and the fixed Bearer token check (MCP).
// Extracted from the probe server so viewer and MCP share one implementation.
import { createRemoteJWKSet, jwtVerify } from "jose";

const jwksCache = new Map();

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
      requiredClaims: ["sub", "exp", "iat", "email"],
    });
    if (payload.email !== env.ACCESS_ALLOWED_EMAIL || typeof payload.sub !== "string") return null;
    return payload.sub;
  } catch {
    return null;
  }
}

// The only static credential accepted is a separately provisioned, high-entropy
// probe token. Store its SHA-256 digest in a Worker secret, not plaintext.
export async function fixedTokenMatches(token, env) {
  const digest = env.STATIC_TOKEN_SHA256;
  if (!/^bbtest_[A-Za-z0-9_-]{43,128}$/.test(token) ||
      !/^[a-f0-9]{64}$/.test(digest || "")) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const want = Uint8Array.from(digest.match(/../g), (x) => parseInt(x, 16));
  let mismatch = 0;
  for (let i = 0; i < bytes.length; i++) mismatch |= bytes[i] ^ want[i];
  return mismatch === 0;
}
