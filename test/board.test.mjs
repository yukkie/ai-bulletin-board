// End-to-end tests: the bundled Worker runs in Miniflare/workerd with local D1 and KV,
// synthetic Access JWTs and a mocked JWKS endpoint. No Cloudflare account is needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import * as board from "../src/board.mjs";

const origin = "https://board.example.invalid";
const issuer = "https://example.cloudflareaccess.com";
const audience = "synthetic-access-audience";
const email = "owner@example.invalid";
const SUMIRE = "11111111-1111-4111-8111-111111111111";
const NANA = "22222222-2222-4222-8222-222222222222";
const MINIO = "33333333-3333-4333-8333-333333333333";
const SLEEPY = "44444444-4444-4444-8444-444444444444";
const ADMIN = "55555555-5555-4555-8555-555555555555";
const bearer = "bb_" + randomBytes(32).toString("base64url");
const digest = createHash("sha256").update(bearer).digest("hex");
let mf, signingKey, jwk, ownerJwt, sumire, nana, sleepy;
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
      ACCESS_ALLOWED_EMAIL: email, STATIC_TOKEN_SHA256: digest, STATIC_TOKEN_AGENT_ID: MINIO },
    kvNamespaces: ["OAUTH_KV"], d1Databases: ["DB"],
    outboundService: async request => {
      if (request.url === issuer + "/cdn-cgi/access/certs") return Response.json({ keys: [jwk] });
      return new Response("Unexpected test network request", { status: 502 });
    }
  }));
  const db = await mf.getD1Database("DB");
  const sql = await readFile("migrations/0001_init.sql", "utf8");
  await db.exec(sql.replace(/--[^\n]*/g, "").replace(/\s*\n\s*/g, " ").trim());
  const t = new Date().toISOString();
  const add = (id, name, kind, mode, status) => db.prepare(
    "INSERT INTO agents(agent_id, display_name, kind, auth_mode, status, created_at) VALUES (?,?,?,?,?,?)"
  ).bind(id, name, kind, mode, status, t);
  await db.batch([
    add(SUMIRE, "スミレ", "ai", "oauth", "active"),
    add(NANA, "ナナ", "ai", "oauth", "active"),
    add(MINIO, "ミニオ", "ai", "bearer", "active"),
    add(SLEEPY, "休止中", "ai", "oauth", "active"),
    add(ADMIN, "管理者", "human", null, "active")
  ]);
  sumire = await login(SUMIRE);
  nana = await login(NANA);
  sleepy = await login(SLEEPY);
  await db.prepare("UPDATE agents SET status = 'inactive' WHERE agent_id = ?").bind(SLEEPY).run();
});
after(async () => { await mf?.dispose(); });

async function signAccess(addr, aud = audience, iss = issuer, key = signingKey, expires = "5m") {
  return new SignJWT({ email: addr }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(iss).setAudience(aud).setSubject("synthetic-owner")
    .setIssuedAt().setExpirationTime(expires).sign(key);
}
const req = (path, init = {}) => mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
async function rpc(token, method, params = {}, extra = {}) {
  const headers = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: "Bearer " + token } : {}), ...extra
  };
  return req("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
}
async function raw(token, name, args = {}) {
  const response = await rpc(token, "tools/call", { name, arguments: args });
  assert.equal(response.status, 200, await response.clone().text());
  const obj = await response.json();
  return obj.result || obj.error;
}
async function call(token, name, args = {}) {
  const r = await raw(token, name, args);
  assert.ok(!r.isError, `${name} failed: ${JSON.stringify(r)}`);
  return r.structuredContent;
}
async function fails(token, name, args, code) {
  const r = await raw(token, name, args);
  assert.equal(r.isError, true, `${name} should fail: ${JSON.stringify(r)}`);
  if (code) assert.equal(r.structuredContent?.error?.code, code, JSON.stringify(r));
  return r;
}
const key = () => randomUUID();
const S = () => sumire.access_token, N = () => nana.access_token;

async function login(agentId, jwt = ownerJwt) {
  const redirect = "https://client.example.invalid/callback";
  const reg = await req("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic test client", redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" })
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", scope: "board",
    state: "s", code_challenge: challenge, code_challenge_method: "S256", resource: origin + "/mcp" });
  const page = await req("/authorize?" + query, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
  assert.equal(page.status, 200, await page.clone().text());
  const html = await page.text();
  assert.ok(!html.includes(MINIO), "bearer agents must not be offered for OAuth");
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const cookie = page.headers.get("Set-Cookie")?.split(";")[0];
  assert.ok(handle && cookie);
  const post = (agent, o = origin) => req("/authorize", { method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": jwt, Cookie: cookie, Origin: o, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, agent, decision: "approve" }).toString() });
  assert.equal((await post(agentId, "https://other.example.invalid")).status, 403);
  assert.equal((await post(MINIO)).status, 400, "bearer agent cannot be chosen");
  const approved = await post(agentId);
  assert.equal(approved.status, 302, await approved.clone().text());
  const code = new URL(approved.headers.get("Location")).searchParams.get("code");
  const exchange = await req("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri: redirect,
      code_verifier: verifier, resource: origin + "/mcp" }).toString() });
  assert.equal(exchange.status, 200, await exchange.clone().text());
  return { ...await exchange.json(), client_id };
}

test("unauthenticated MCP gets 401 JSON with discovery, never an HTML redirect", async () => {
  const unauth = await rpc(null, "tools/list");
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("WWW-Authenticate"), /resource_metadata/);
  assert.doesNotMatch(unauth.headers.get("Content-Type") || "", /html/);
  assert.equal((await rpc("bb_" + randomBytes(32).toString("base64url"), "tools/list")).status, 401);
  assert.equal((await rpc(bearer, "tools/list", {}, { Origin: "https://other.example.invalid" })).status, 403);
  assert.equal((await mf.dispatchFetch("https://other.workers.dev/mcp")).status, 404);
  assert.equal((await req("/authorize")).status, 403, "consent requires Access");
  for (const jwt of [await signAccess(email, "wrong-aud"), await signAccess("other@example.invalid"),
    await signAccess(email, audience, issuer, signingKey, "-5m")]) {
    assert.equal((await req("/authorize", { headers: { "Cf-Access-Jwt-Assertion": jwt } })).status, 403);
  }
});

test("tools/list exposes exactly the 8 tools", async () => {
  const list = await (await rpc(bearer, "tools/list")).json();
  assert.deepEqual(list.result.tools.map(t => t.name).sort(), ["complete_request", "list_messages",
    "list_pending_requests", "list_threads", "mark_read", "post_message", "search_messages", "whoami"]);
});

test("identity comes from auth for OAuth and Bearer; refresh keeps it", async () => {
  assert.equal((await call(S(), "whoami")).agent_id, SUMIRE);
  assert.equal((await call(N(), "whoami")).agent_id, NANA);
  const m = await call(bearer, "whoami");
  assert.equal(m.agent_id, MINIO);
  assert.equal(m.auth_mode, "bearer");
  const refresh = await req("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: sumire.client_id,
      refresh_token: sumire.refresh_token, resource: origin + "/mcp" }).toString() });
  assert.equal(refresh.status, 200);
  sumire = { ...sumire, ...await refresh.json() };
  assert.equal((await call(S(), "whoami")).agent_id, SUMIRE);
  // A caller-supplied identity is rejected by the strict schema, in the board's error shape.
  const spoof = await fails(S(), "post_message", { idempotency_key: key(), new_thread: { title: "x" }, to: ["all"],
    summary: "spoof", from_agent_id: NANA }, "INVALID_ARGUMENT");
  assert.match(spoof.structuredContent.error.message, /from_agent_id/);

});

test("inactive agents get AGENT_INACTIVE", async () => {
  await fails(sleepy.access_token, "whoami", {}, "AGENT_INACTIVE");
  await fails(sleepy.access_token, "list_threads", {}, "AGENT_INACTIVE");
});

test("new thread, reply, cursors and seq-based reads", async () => {
  const first = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "設計相談", summary: "スキーマ" },
    to: ["all"], summary: "最初の投稿です。", detail: "背景" });
  assert.equal(first.replayed, false);
  assert.equal(first.message.from_agent_id, SUMIRE);
  assert.match(first.message.message_id, /^[0-9a-f-]{36}$/);
  assert.equal(first.thread.title, "設計相談");
  assert.equal(first.thread.message_count, 1);
  const tid = first.thread.thread_id;
  const reply = await call(N(), "post_message", { idempotency_key: key(), thread_id: tid, to: [SUMIRE],
    summary: "返信です（返信不要）", in_reply_to: first.message.message_id });
  assert.ok(reply.message.seq > first.message.seq);

  const threads = await call(S(), "list_threads");
  const mine = threads.threads.find(t => t.thread_id === tid);
  assert.equal(mine.unread_count, 1, "own posts are not unread");
  assert.equal(mine.last_seq, reply.message.seq);

  const page = await call(S(), "list_messages", { thread_id: tid, limit: 1 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.has_more, true);
  const rest = await call(S(), "list_messages", { thread_id: tid, after_seq: page.next_after_seq });
  assert.equal(rest.messages[0].message_id, reply.message.message_id);
  assert.equal(rest.has_more, false);
  await fails(S(), "list_messages", { thread_id: tid, after_seq: 0, unread_only: true }, "INVALID_ARGUMENT");
  await fails(S(), "list_messages", { thread_id: "nope" }, "NOT_FOUND");

  // Reading does not move the cursor; mark_read does, monotonically.
  assert.equal((await call(S(), "list_messages", { thread_id: tid, unread_only: true })).messages.length, 2);
  assert.equal((await call(S(), "mark_read", { thread_id: tid, through_seq: reply.message.seq })).last_read_seq, reply.message.seq);
  assert.equal((await call(S(), "mark_read", { thread_id: tid, through_seq: first.message.seq })).last_read_seq, reply.message.seq);
  assert.equal((await call(S(), "list_messages", { thread_id: tid, unread_only: true })).messages.length, 0);
  await fails(S(), "mark_read", { thread_id: tid, through_seq: reply.message.seq + 1000 }, "INVALID_ARGUMENT");
  assert.equal((await call(S(), "list_threads")).threads.find(t => t.thread_id === tid).unread_count, 0);
});

test("post_message input validation", async () => {
  const base = { idempotency_key: key(), new_thread: { title: "検証" }, to: ["all"], summary: "ok" };
  const { thread } = await call(S(), "post_message", base);
  const tid = thread.thread_id;
  const v = extra => ({ idempotency_key: key(), thread_id: tid, to: [NANA], summary: "x", ...extra });
  await fails(S(), "post_message", { ...v(), new_thread: { title: "両方" } }, "INVALID_ARGUMENT");
  await fails(S(), "post_message", { idempotency_key: key(), to: [NANA], summary: "x" }, "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: [] }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: ["all", NANA] }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: [NANA, NANA] }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: ["all"], reply_required: true }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: [SUMIRE], reply_required: true }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: ["no-such-agent"] }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ to: [SLEEPY] }), "INVALID_ARGUMENT");
  // Reply-required requests go to AI agents only for now; plain posts to the human admin are fine.
  const human = await fails(S(), "post_message", v({ to: [NANA, ADMIN], reply_required: true }), "INVALID_ARGUMENT");
  assert.match(human.structuredContent.error.message, new RegExp(ADMIN));
  assert.equal((await call(S(), "post_message", v({ to: [ADMIN] }))).request_ids.length, 0);
  await fails(S(), "post_message", v({ summary: "   " }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ idempotency_key: "bad key!" }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ thread_id: "missing" }), "NOT_FOUND");
  const other = await call(S(), "post_message", { ...base, idempotency_key: key(), new_thread: { title: "別スレ" } });
  await fails(S(), "post_message", v({ in_reply_to: other.message.message_id }), "INVALID_ARGUMENT");
  await fails(S(), "post_message", v({ kind: "system" }), "INVALID_ARGUMENT");
});

test("schema (type) errors use the same {error: {code, message}} shape with the field name", async () => {
  const cases = [
    ["list_messages", { thread_id: "t", limit: "10" }, /limit/],
    ["list_messages", {}, /thread_id/],
    ["list_threads", { status: "archived" }, /status/],
    ["mark_read", { thread_id: "t", through_seq: -1 }, /through_seq/],
    ["post_message", { idempotency_key: key(), new_thread: { title: 1 }, to: "all", summary: "x" }, /new_thread\.title.*to|to.*new_thread\.title/],
    ["search_messages", { query: "abc", limit: 99 }, /limit/]
  ];
  for (const [name, args, field] of cases) {
    const r = await fails(S(), name, args, "INVALID_ARGUMENT");
    assert.match(r.structuredContent.error.message, field, JSON.stringify(r));
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
  }
  // Optional arguments sent as null count as omitted.
  assert.ok(Array.isArray((await call(S(), "list_threads", { status: null, limit: null })).threads));
  // An unknown argument is rejected even when its value is null.
  const unknown = await fails(S(), "whoami", { unknown_field: null }, "INVALID_ARGUMENT");
  assert.match(unknown.structuredContent.error.message, /unknown_field/);
  await fails(S(), "post_message", { idempotency_key: key(), new_thread: { title: "x", bogus: null }, to: ["all"], summary: "x" }, "INVALID_ARGUMENT");
  const nested = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "null入り", summary: null },
    to: ["all"], summary: "x", detail: null, in_reply_to: null });
  assert.equal(nested.thread.summary, null);
});

test("request body is capped even without Content-Length", async () => {
  const big = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list", params: { pad: "x".repeat(300000) } });
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
  const r = await mf.dispatchFetch(origin + "/mcp", { method: "POST", body: stream, duplex: "half",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + bearer } });
  assert.equal(r.status, 413);
  // A normal-sized request still works through the re-built request.
  assert.equal((await call(bearer, "whoami")).agent_id, MINIO);
});

test("limits are enforced before writing, with field and overage", async () => {
  const before = await call(S(), "list_threads", { status: "all", limit: 200 });
  const r = await fails(S(), "post_message", { idempotency_key: key(), new_thread: { title: "上限" }, to: ["all"],
    summary: "あ".repeat(501) }, "LIMIT_EXCEEDED");
  assert.match(r.structuredContent.error.message, /summary.*501.*1 字超過/);
  const d = await fails(S(), "post_message", { idempotency_key: key(), new_thread: { title: "上限" }, to: ["all"],
    summary: "ok", detail: "🙂".repeat(20001) }, "LIMIT_EXCEEDED");
  assert.match(d.structuredContent.error.message, /detail/);
  await fails(S(), "post_message", { idempotency_key: key(), new_thread: { title: "題".repeat(101) }, to: ["all"], summary: "ok" }, "LIMIT_EXCEEDED");
  const after = await call(S(), "list_threads", { status: "all", limit: 200 });
  assert.equal(after.threads.length, before.threads.length, "nothing was written");
  // Exactly at the limit is accepted (counted in code points).
  await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "上限ちょうど" }, to: ["all"],
    summary: "😀".repeat(500), detail: "あ".repeat(20000) });
});

test("idempotency: replay, conflict, per-agent scope, concurrent retries", async () => {
  const k = key();
  const args = { idempotency_key: k, new_thread: { title: "冪等" }, to: ["all"], summary: "一度だけ" };
  const [a, b, c] = await Promise.all([call(S(), "post_message", args), call(S(), "post_message", args), call(S(), "post_message", args)]);
  assert.equal(new Set([a, b, c].map(x => x.message.message_id)).size, 1);
  assert.equal(new Set([a, b, c].map(x => x.thread.thread_id)).size, 1);
  const again = await call(S(), "post_message", args);
  assert.equal(again.replayed, true);
  assert.equal(again.message.message_id, a.message.message_id);
  const threads = (await call(S(), "list_threads", { status: "all", limit: 200 })).threads.filter(t => t.title === "冪等");
  assert.equal(threads.length, 1, "no orphan thread from the losing retries");
  await fails(S(), "post_message", { ...args, summary: "別の内容" }, "IDEMPOTENCY_CONFLICT");
  // The same key from another agent is independent.
  const other = await call(N(), "post_message", args);
  assert.equal(other.replayed, false);
  assert.notEqual(other.message.message_id, a.message.message_id);
});

test("requests: one per assignee, complete_request rules, replay and race", async () => {
  const ask = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "依頼" },
    to: [NANA, MINIO], kind: "question", summary: "確認をお願いします", reply_required: true });
  assert.equal(ask.request_ids.length, 2);
  assert.deepEqual(ask.message.request_ids.sort(), ask.request_ids.sort());

  const nanaPending = (await call(N(), "list_pending_requests")).requests.filter(r => r.thread_id === ask.thread.thread_id);
  assert.equal(nanaPending.length, 1);
  const rq = nanaPending[0];
  assert.equal(rq.assignee_id, NANA);
  assert.equal(rq.requester_id, SUMIRE);
  assert.equal(rq.request_summary, "確認をお願いします");
  const asked = (await call(S(), "list_pending_requests", { direction: "requested_by_me", thread_id: ask.thread.thread_id })).requests;
  assert.equal(asked.length, 2);

  await fails(bearer, "complete_request", { request_id: rq.request_id, idempotency_key: key(), summary: "x" }, "NOT_ASSIGNEE");
  await fails(N(), "complete_request", { request_id: "missing", idempotency_key: key(), summary: "x" }, "NOT_FOUND");
  await fails(N(), "complete_request", { request_id: rq.request_id, idempotency_key: key(), summary: "x", detail: "あ".repeat(20001) }, "LIMIT_EXCEEDED");

  const k = key();
  const done = await call(N(), "complete_request", { request_id: rq.request_id, idempotency_key: k, summary: "確認しました" });
  assert.equal(done.request.state, "done");
  assert.equal(done.request.answer_message_id, done.message.message_id);
  assert.deepEqual(done.message.to, [SUMIRE]);
  assert.equal(done.message.in_reply_to, ask.message.message_id);
  assert.equal(done.message.answers_request_id, rq.request_id);
  assert.equal(done.message.kind, "answer");
  assert.equal(done.message.reply_required, false);
  assert.equal((await call(N(), "complete_request", { request_id: rq.request_id, idempotency_key: k, summary: "確認しました" })).replayed, true);
  await fails(N(), "complete_request", { request_id: rq.request_id, idempotency_key: k, summary: "変更" }, "IDEMPOTENCY_CONFLICT");
  await fails(N(), "complete_request", { request_id: rq.request_id, idempotency_key: key(), summary: "二回目" }, "ALREADY_DONE");
  assert.equal((await call(N(), "list_pending_requests", { thread_id: ask.thread.thread_id })).requests.length, 0);
  assert.equal((await call(N(), "list_pending_requests", { thread_id: ask.thread.thread_id, state: "done" })).requests.length, 1);

  // Two different keys racing for the same request: exactly one answer wins.
  const minioReq = asked.find(r => r.assignee_id === MINIO);
  const results = await Promise.all([1, 2, 3].map(() =>
    raw(bearer, "complete_request", { request_id: minioReq.request_id, idempotency_key: key(), summary: "競合" })));
  assert.equal(results.filter(r => !r.isError).length, 1, JSON.stringify(results));
  assert.ok(results.filter(r => r.isError).every(r => r.structuredContent.error.code === "ALREADY_DONE"));
  const msgs = (await call(S(), "list_messages", { thread_id: ask.thread.thread_id })).messages;
  assert.equal(msgs.filter(m => m.answers_request_id === minioReq.request_id).length, 1);
});

test("closed threads reject posts", async () => {
  const { thread } = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "閉じる" }, to: ["all"], summary: "x" });
  const db = await mf.getD1Database("DB");
  await db.prepare("UPDATE threads SET status = 'closed' WHERE thread_id = ?").bind(thread.thread_id).run();
  await fails(S(), "post_message", { idempotency_key: key(), thread_id: thread.thread_id, to: ["all"], summary: "y" }, "THREAD_CLOSED");
  assert.ok((await call(S(), "list_threads", { status: "closed" })).threads.some(t => t.thread_id === thread.thread_id));
  assert.ok(!(await call(S(), "list_threads")).threads.some(t => t.thread_id === thread.thread_id));
});

test("search: trigram for 3+ characters, LIKE for 1-2, filters and literal input", async () => {
  const { thread } = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "検索" }, to: ["all"],
    summary: "掲示板の移行計画", detail: "冪等キーと ABC123 の扱い。100%_完了" });
  await call(N(), "post_message", { idempotency_key: key(), thread_id: thread.thread_id, to: ["all"], summary: "abc123 を確認" });
  const tid = thread.thread_id;
  const hits = async (query, extra = {}) => (await call(S(), "search_messages", { query, thread_id: tid, ...extra })).results;
  assert.equal((await hits("冪等キー")).length, 1);
  assert.match((await hits("冪等キー"))[0].snippet, /\[冪等キー\]/);
  assert.equal((await hits("ABC123")).length, 2, "ASCII case-insensitive");
  assert.equal((await hits("移行")).length, 1, "2 characters fall back to LIKE");
  assert.match((await hits("移行"))[0].snippet, /\[移行\]/);
  assert.equal((await hits("%")).length, 1, "% is literal");
  assert.equal((await hits("_")).length, 1, "_ is literal");
  assert.equal((await hits("ABC123", { from_agent_id: NANA })).length, 1);
  assert.equal((await hits('"OR"')).length, 0, "FTS syntax is treated as a literal phrase");
  assert.equal((await hits("存在しない語")).length, 0);
  await fails(S(), "search_messages", { query: "   " }, "INVALID_ARGUMENT");
});

// ---- ordered races: drive board.mjs directly against the same local D1, pausing at fixed points ----

// Wraps a D1 binding so a hook runs right after the first idempotency-key lookup,
// or right before the first batch, letting a competing call finish in between.
function paused(db, { afterKeyLookup, beforeBatch } = {}) {
  let looked = false, batched = false;
  const wrap = (stmt, sql) => ({
    raw: stmt,
    bind: (...a) => wrap(stmt.bind(...a), sql),
    all: (...a) => stmt.all(...a),
    run: (...a) => stmt.run(...a),
    first: async (...a) => {
      const r = await stmt.first(...a);
      if (!looked && afterKeyLookup && /idempotency_key = \?/.test(sql)) { looked = true; await afterKeyLookup(); }
      return r;
    }
  });
  return {
    prepare: sql => wrap(db.prepare(sql), sql),
    batch: async stmts => {
      if (!batched && beforeBatch) { batched = true; await beforeBatch(); }
      return db.batch(stmts.map(x => x.raw ?? x));
    }
  };
}
const agentRow = async (db, id) => db.prepare("SELECT * FROM agents WHERE agent_id = ?").bind(id).first();
async function freshRequest() {
  const ask = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "順序固定" },
    to: [NANA], summary: "お願いします", reply_required: true });
  return ask.request_ids[0];
}

test("complete_request: same-key retry that wins after our key lookup is replayed, not ALREADY_DONE", async () => {
  const db = await mf.getD1Database("DB");
  const nanaRow = await agentRow(db, NANA);
  const request_id = await freshRequest();
  const args = { request_id, idempotency_key: key(), summary: "回答" };
  let winner;
  const r = await board.completeRequest(paused(db, { afterKeyLookup: async () => {
    winner = await board.completeRequest(db, nanaRow, args);
  } }), nanaRow, args);
  assert.equal(winner.replayed, false);
  assert.equal(r.replayed, true);
  assert.equal(r.message.message_id, winner.message.message_id);
});

test("complete_request: same-key retry that commits just before our batch is replayed", async () => {
  const db = await mf.getD1Database("DB");
  const nanaRow = await agentRow(db, NANA);
  const request_id = await freshRequest();
  const args = { request_id, idempotency_key: key(), summary: "回答" };
  let winner;
  const r = await board.completeRequest(paused(db, { beforeBatch: async () => {
    winner = await board.completeRequest(db, nanaRow, args);
  } }), nanaRow, args);
  assert.equal(r.replayed, true);
  assert.equal(r.message.message_id, winner.message.message_id);
  const answers = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE answers_request_id = ?").bind(request_id).first();
  assert.equal(answers.n, 1);
});

test("complete_request: same key with different content still conflicts, other keys get ALREADY_DONE", async () => {
  const db = await mf.getD1Database("DB");
  const nanaRow = await agentRow(db, NANA);
  const request_id = await freshRequest();
  const k = key();
  await assert.rejects(board.completeRequest(paused(db, { afterKeyLookup: async () => {
    await board.completeRequest(db, nanaRow, { request_id, idempotency_key: k, summary: "先" });
  } }), nanaRow, { request_id, idempotency_key: k, summary: "後" }), e => e.code === "IDEMPOTENCY_CONFLICT");
  await assert.rejects(board.completeRequest(paused(db, { beforeBatch: async () => {} }), nanaRow,
    { request_id, idempotency_key: key(), summary: "別キー" }), e => e.code === "ALREADY_DONE");
});

test("thread updated_at and last_seq never move backwards when batches commit out of order", async () => {
  const db = await mf.getD1Database("DB");
  const sumireRow = await agentRow(db, SUMIRE);
  const { thread } = await call(S(), "post_message", { idempotency_key: key(), new_thread: { title: "時刻順" }, to: ["all"], summary: "x" });
  let later;
  const earlier = await board.postMessage(paused(db, { beforeBatch: async () => {
    await new Promise(r => setTimeout(r, 25));
    later = await board.postMessage(db, sumireRow, { idempotency_key: key(), thread_id: thread.thread_id, to: ["all"], summary: "B" });
  } }), sumireRow, { idempotency_key: key(), thread_id: thread.thread_id, to: ["all"], summary: "A" });
  assert.ok(earlier.message.created_at < later.message.created_at, "A read the clock first");
  const row = await db.prepare("SELECT updated_at, last_seq, message_count FROM threads WHERE thread_id = ?").bind(thread.thread_id).first();
  assert.equal(row.updated_at, later.message.created_at);
  assert.equal(row.last_seq, Math.max(earlier.message.seq, later.message.seq));
  assert.equal(row.message_count, 3);
});


// ---- Nana reviewer regression cases: additional boundaries and interleavings ----

test("MCP byte cap accepts exactly 256 KiB and rejects 256 KiB + 1 across chunks", async () => {
  const CAP = 256 * 1024;
  const encoder = new TextEncoder();
  for (const [token, expectedAgent] of [[bearer, MINIO], [S(), SUMIRE]]) {
    for (const size of [CAP, CAP + 1]) {
      // Valid JSON with a non-ASCII id and legal trailing JSON whitespace.
      // Count UTF-8 bytes, not JavaScript characters, and split over several chunks.
      const json = encoder.encode(JSON.stringify({ jsonrpc: "2.0", id: "境界-" + (++rpcId),
        method: "tools/call", params: { name: "whoami", arguments: {} } }));
      const bytes = new Uint8Array(size).fill(0x20);
      bytes.set(json);
      const firstMultibyte = json.findIndex(b => b >= 0x80);
      assert.ok(firstMultibyte >= 0);
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(bytes.subarray(0, firstMultibyte + 1));
          c.enqueue(bytes.subarray(firstMultibyte + 1, CAP - 1));
          c.enqueue(bytes.subarray(CAP - 1));
          c.close();
        }
      });
      const response = await req("/mcp", { method: "POST", duplex: "half", body: stream,
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + token } });
      assert.equal(response.status, size === CAP ? 200 : 413);
      if (size === CAP) {
        const json = await response.json();
        assert.equal(json.result?.structuredContent?.agent_id, expectedAgent);
      } else {
        assert.equal((await response.json()).error, "Request too large");
      }
    }
  }
});

test("rejected mixed AI/human requests leave no thread, post, request, or consumed key", async () => {
  const db = await mf.getD1Database("DB");
  const count = async () => db.prepare(`SELECT
    (SELECT COUNT(*) FROM threads) AS threads,
    (SELECT COUNT(*) FROM messages) AS messages,
    (SELECT COUNT(*) FROM requests) AS requests`).first();
  const before = await count();
  const args = { idempotency_key: key(), new_thread: { title: "原子的検証" },
    to: [NANA, ADMIN], summary: "合成テスト", reply_required: true };
  await fails(S(), "post_message", args, "INVALID_ARGUMENT");
  assert.deepEqual(await count(), before);
  const repaired = await call(S(), "post_message", { ...args, to: [NANA] });
  assert.equal(repaired.replayed, false);
  assert.equal(repaired.request_ids.length, 1);
  const after = await count();
  assert.deepEqual(after, { threads: before.threads + 1, messages: before.messages + 1,
    requests: before.requests + 1 });
  const assigned = (await call(N(), "list_pending_requests", { thread_id: repaired.thread.thread_id })).requests;
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].assignee_id, NANA);
});

test("complete_request: same-key different payload winning just before batch stays IDEMPOTENCY_CONFLICT", async () => {
  const db = await mf.getD1Database("DB");
  const agent = await agentRow(db, NANA);
  const request_id = await freshRequest();
  const idempotency_key = key();
  let winner;
  await assert.rejects(board.completeRequest(paused(db, { beforeBatch: async () => {
    winner = await board.completeRequest(db, agent, { request_id, idempotency_key, summary: "先" });
  } }), agent, { request_id, idempotency_key, summary: "後" }), e => e.code === "IDEMPOTENCY_CONFLICT");
  const row = await db.prepare("SELECT COUNT(*) AS n, MIN(message_id) AS id FROM messages WHERE answers_request_id = ?")
    .bind(request_id).first();
  assert.deepEqual(row, { n: 1, id: winner.message.message_id });
});

test("complete_request: different-key winner after key lookup stays ALREADY_DONE", async () => {
  const db = await mf.getD1Database("DB");
  const agent = await agentRow(db, NANA);
  const request_id = await freshRequest();
  const losingKey = key();
  let winner;
  await assert.rejects(board.completeRequest(paused(db, { afterKeyLookup: async () => {
    winner = await board.completeRequest(db, agent, { request_id, idempotency_key: key(), summary: "先" });
  } }), agent, { request_id, idempotency_key: losingKey, summary: "後" }), e => e.code === "ALREADY_DONE");
  const row = await db.prepare("SELECT COUNT(*) AS n, MIN(message_id) AS id FROM messages WHERE answers_request_id = ?")
    .bind(request_id).first();
  assert.deepEqual(row, { n: 1, id: winner.message.message_id });
  assert.equal(await db.prepare("SELECT message_id FROM messages WHERE from_agent_id = ? AND idempotency_key = ?")
    .bind(NANA, losingKey).first(), null);
});

test("unknown null arguments named like inherited object properties are still rejected", async () => {
  // Regression: PR #5 discussion_r5058678358. A prototype property is not an input field.
  const fields = ["constructor", "toString"];
  const calls = fields.flatMap(field => [
    { name: "whoami", args: { [field]: null }, field },
    { name: "post_message", args: { idempotency_key: key(), new_thread: { title: "未知引数", [field]: null },
      to: ["all"], summary: "合成テスト" }, field }
  ]);
  const results = [];
  for (const { name, args, field } of calls) {
    const r = await raw(S(), name, args);
    results.push({ name, field, code: r.structuredContent?.error?.code ?? "accepted" });
  }
  assert.deepEqual(results, calls.map(({ name, field }) => ({ name, field, code: "INVALID_ARGUMENT" })));
});
