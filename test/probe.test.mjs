import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://board-probe.example.invalid";
const issuer = "https://example.cloudflareaccess.com";
const audience = "synthetic-access-audience";
const email = "owner@example.invalid";
const token = "bbtest_" + randomBytes(32).toString("base64url");
const digest = createHash("sha256").update(token).digest("hex");
let mf, signingKey, jwk, ownerJwt, first, second;
let rpcId = 0;

before(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  jwk = { ...await exportJWK(pair.publicKey), alg: "RS256", kid: "test-key", use: "sig" };
  ownerJwt = await signAccess(email);
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: "dist/index.js", compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    bindings: { PUBLIC_ORIGIN: origin, ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience,
      ACCESS_ALLOWED_EMAIL: email, STATIC_TOKEN_SHA256: digest },
    kvNamespaces: ["OAUTH_KV"], d1Databases: ["DB"],
    outboundService: async request => {
      if (request.url === issuer + "/cdn-cgi/access/certs") {
        return Response.json({ keys: [jwk] });
      }
      return new Response("Unexpected test network request", { status: 502 });
    }
  }));
  const db = await mf.getD1Database("DB");
  await db.prepare(await readFile("migrations/0001_probe.sql", "utf8")).run();
});
after(async () => { await mf?.dispose(); });

async function signAccess(addr, aud = audience, iss = issuer, key = signingKey, expires = "5m") {
  return new SignJWT({ email: addr }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(iss).setAudience(aud).setSubject("synthetic-owner")
    .setIssuedAt().setExpirationTime(expires).sign(key);
}
async function req(path, init = {}) {
  return mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
}
async function rpc(bearer, method, params = {}, extra = {}) {
  const headers = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...extra
  };
  return req("/mcp", { method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
}
async function call(bearer, name, args = {}) {
  const response = await rpc(bearer, "tools/call", { name, arguments: args });
  assert.equal(response.status, 200, await response.clone().text());
  const obj = await response.json();
  return obj.result || obj.error;
}
async function login(agent, jwt = ownerJwt) {
  const redirect = "https://client.example.invalid/callback";
  const reg = await req("/oauth/register", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      client_name: "Synthetic test client", redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none"
    })
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const {client_id} = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    client_id, redirect_uri: redirect, response_type: "code", scope: "probe",
    state: "synthetic-state", code_challenge: challenge, code_challenge_method: "S256",
    resource: origin + "/mcp"
  });
  const page = await req("/authorize?" + query, { headers: {"Cf-Access-Jwt-Assertion": jwt} });
  assert.equal(page.status, 200, await page.clone().text());
  assert.equal(page.headers.get("Referrer-Policy"), "strict-origin");
  const html = await page.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle, html);
  const cookie = page.headers.get("Set-Cookie")?.split(";")[0];
  assert.ok(cookie);
  const form = new URLSearchParams({ handle, agent, decision: "approve" });
  const rejected = await req("/authorize", { method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": jwt, Cookie: cookie, Origin: "https://other.example.invalid",
      "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() });
  assert.equal(rejected.status,403);
  for (const invalidOrigin of [undefined, "null"]) {
    const invalid = await req("/authorize", { method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": jwt, Cookie: cookie,
        ...(invalidOrigin !== undefined ? { Origin: invalidOrigin } : {}),
        "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() });
    assert.equal(invalid.status, 403);
  }
  const approved = await req("/authorize", { method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": jwt, Cookie: cookie, Origin: origin,
      "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() });
  assert.equal(approved.status, 302, await approved.clone().text());
  const callback = new URL(approved.headers.get("Location"));
  assert.equal(callback.searchParams.get("state"), "synthetic-state");
  assert.ok(callback.searchParams.get("code"));
  const exchange = await req("/oauth/token", {
    method: "POST", headers: {"Content-Type":"application/x-www-form-urlencoded"},
    body: new URLSearchParams({ grant_type: "authorization_code", code: callback.searchParams.get("code"),
      client_id, redirect_uri: redirect, code_verifier: verifier, resource: origin + "/mcp" }).toString()
  });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  const credentials = await exchange.json();
  assert.ok(credentials.access_token);
  assert.ok(credentials.refresh_token);
  return { ...credentials, client_id };
}

test("discovery, unauthorized and invalid static token", async () => {
  const unauth = await rpc(null, "tools/list");
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("WWW-Authenticate"), /resource_metadata/);
  const metadata = await req("/.well-known/oauth-protected-resource/mcp");
  assert.equal(metadata.status, 200, await metadata.clone().text());
  assert.equal((await metadata.json()).resource, origin + "/mcp");
  assert.equal((await rpc("bbtest_" + randomBytes(32).toString("base64url"), "tools/list")).status, 401);
  assert.equal((await rpc(token, "tools/list", {}, {Origin:"https://other.example.invalid"})).status, 403);
  assert.equal((await mf.dispatchFetch("https://wrong.example.invalid/mcp")).status, 404);
});
test("fixed Bearer: initialize, enumerate exactly three tools, identify", async () => {
  const init = await rpc(token, "initialize", {protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"test", version:"1"}});
  assert.equal(init.status, 200, await init.clone().text());
  assert.equal((await init.json()).result.serverInfo.name, "board-connectivity-probe");
  const list = await rpc(token, "tools/list");
  assert.deepEqual((await list.json()).result.tools.map(t => t.name).sort(), ["list_messages","post_message","whoami"]);
  assert.deepEqual((await call(token,"whoami")).structuredContent, {agent_id:"agent-c",auth_mode:"fixed_bearer"});
});
test("Access gate denies missing, wrong audience/issuer/owner/signature, and expired tokens", async () => {
  assert.equal((await req("/authorize")).status, 403);
  const forged = await generateKeyPair("RS256");
  for (const jwt of [await signAccess(email,"wrong-aud"), await signAccess("other@example.invalid"),
    await signAccess(email,audience,"https://wrong.cloudflareaccess.com"),
    await signAccess(email,audience,issuer,forged.privateKey),
    await signAccess(email,audience,issuer,signingKey,"-5m")]) {
    assert.equal((await req("/authorize",{headers:{"Cf-Access-Jwt-Assertion":jwt}})).status,403);
  }
});
test("OAuth consent and PKCE grant distinct identities, scope and refresh survive", async () => {
  first = await login("agent-a");
  second = await login("agent-b");
  assert.deepEqual((await call(first.access_token,"whoami")).structuredContent,{agent_id:"agent-a",auth_mode:"oauth"});
  assert.deepEqual((await call(second.access_token,"whoami")).structuredContent,{agent_id:"agent-b",auth_mode:"oauth"});
  const refresh = await req("/oauth/token", {method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:new URLSearchParams({grant_type:"refresh_token",client_id:first.client_id,refresh_token:first.refresh_token,resource:origin+"/mcp"}).toString()});
  assert.equal(refresh.status,200,await refresh.clone().text());
  first = {...first,...await refresh.json()};
  assert.equal((await call(first.access_token,"whoami")).structuredContent.agent_id,"agent-a");
});
test("cross-agent read/write, concurrent retry, different payload and spoof rejected", async () => {
  const id = randomUUID(), body = "synthetic probe A to B";
  const [a,b] = await Promise.all([
    call(first.access_token,"post_message",{message_id:id,body}),
    call(first.access_token,"post_message",{message_id:id,body})
  ]);
  assert.deepEqual(a.structuredContent,b.structuredContent);
  const rows = (await call(second.access_token,"list_messages",{})).structuredContent.messages;
  assert.equal(rows.length,1);
  assert.equal(rows[0].from_agent_id,"agent-a");
  assert.equal(rows[0].body,body);
  assert.equal((await call(first.access_token,"post_message",{message_id:id,body:"changed"})).isError,true);
  assert.equal((await call(token,"post_message",{message_id:id,body})).isError,true);
  const spoof = await call(token,"post_message",{message_id:randomUUID(),body:"spoof",from_agent_id:"agent-a"});
  assert.ok(spoof.isError || spoof.code,JSON.stringify(spoof));
  const next = await call(token,"post_message",{message_id:randomUUID(),body:"synthetic reply"});
  assert.equal(next.structuredContent.message.from_agent_id,"agent-c");
  const page = (await call(first.access_token,"list_messages",{after_seq:rows[0].seq,limit:1})).structuredContent;
  assert.equal(page.messages.length,1);
  assert.equal(page.messages[0].from_agent_id,"agent-c");
});
