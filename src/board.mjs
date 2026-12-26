// Board domain logic on D1. Every function takes the authenticated agent row;
// no caller-supplied identity is ever used (doc/Architecture.md, issues #3/#4).

export const LIMITS = { summary: 500, detail: 20000, title: 100, threadSummary: 500 };
export const POST_KINDS = ["post", "question", "task", "answer", "result"];
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/;

export class BoardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const now = () => new Date().toISOString();
const chars = s => [...(s ?? "")].length;
const uuid = () => crypto.randomUUID();

async function sha256Hex(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function checkLength(field, value, max) {
  const n = chars(value);
  if (n > max) throw new BoardError("LIMIT_EXCEEDED", `${field} は ${max} 字までです（${n} 字、${n - max} 字超過）`);
}

function checkKey(key) {
  if (!IDEMPOTENCY_KEY.test(key)) {
    throw new BoardError("INVALID_ARGUMENT", "idempotency_key は1〜128字の英数字・-・_ です");
  }
}

function requireText(field, value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BoardError("INVALID_ARGUMENT", `${field} は空にできません`);
  }
}

export function requireActive(agent) {
  if (agent.status !== "active") throw new BoardError("AGENT_INACTIVE", "この参加者は現在有効ではありません");
}

const isUniqueKeyError = e => /UNIQUE constraint failed: messages\.from_agent_id, messages\.idempotency_key/.test(String(e?.message));
const isNotPendingError = e => /REQUEST_NOT_PENDING/.test(String(e?.message));

// ---------- row shaping ----------

async function requestIdsFor(db, messageIds) {
  const map = new Map(messageIds.map(id => [id, []]));
  if (!messageIds.length) return map;
  const marks = messageIds.map(() => "?").join(",");
  const { results } = await db.prepare(
    `SELECT request_id, request_message_id FROM requests WHERE request_message_id IN (${marks}) ORDER BY request_id`
  ).bind(...messageIds).all();
  for (const r of results) map.get(r.request_message_id)?.push(r.request_id);
  return map;
}

function shapeMessage(row, requestIds) {
  return {
    seq: row.seq,
    message_id: row.message_id,
    thread_id: row.thread_id,
    from_agent_id: row.from_agent_id,
    to: JSON.parse(row.to_json),
    kind: row.kind,
    in_reply_to: row.in_reply_to,
    reply_required: row.reply_required === 1,
    request_ids: requestIds ?? [],
    answers_request_id: row.answers_request_id,
    summary: row.summary,
    detail: row.detail,
    legacy_body: row.legacy_body,
    created_at: row.created_at,
    created_at_source: row.created_at_source
  };
}

async function shapeMessages(db, rows) {
  const ids = await requestIdsFor(db, rows.map(r => r.message_id));
  return rows.map(r => shapeMessage(r, ids.get(r.message_id)));
}

async function threadView(db, agentId, threadId) {
  const row = await db.prepare(`
    SELECT t.*, COALESCE(c.last_read_seq, 0) AS my_last_read_seq,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id
         AND m.seq > COALESCE(c.last_read_seq, 0) AND m.from_agent_id <> ?1) AS unread_count
    FROM threads t
    LEFT JOIN thread_cursors c ON c.thread_id = t.thread_id AND c.agent_id = ?1
    WHERE t.thread_id = ?2`).bind(agentId, threadId).first();
  return row && shapeThread(row);
}

function shapeThread(row) {
  return {
    thread_id: row.thread_id, title: row.title, summary: row.summary, status: row.status,
    created_by: row.created_by, created_at: row.created_at, updated_at: row.updated_at,
    last_seq: row.last_seq, message_count: row.message_count,
    my_last_read_seq: row.my_last_read_seq, unread_count: row.unread_count
  };
}

async function getRequest(db, requestId) {
  return db.prepare("SELECT * FROM requests WHERE request_id = ?").bind(requestId).first();
}

function shapeRequest(r) {
  return {
    request_id: r.request_id, thread_id: r.thread_id, request_message_id: r.request_message_id,
    requester_id: r.requester_id, assignee_id: r.assignee_id, state: r.state,
    created_at: r.created_at, completed_at: r.completed_at, answer_message_id: r.answer_message_id
  };
}

// ---------- tools ----------

export function whoami(agent) {
  requireActive(agent);
  return { agent_id: agent.agent_id, display_name: agent.display_name, auth_mode: agent.auth_mode, server_time: now() };
}

export async function listThreads(db, agent, { status = "open", limit = 50 }) {
  requireActive(agent);
  const filter = status === "all" ? "" : "WHERE t.status = ?2";
  const binds = status === "all" ? [agent.agent_id, limit] : [agent.agent_id, status, limit];
  const limitMark = status === "all" ? "?2" : "?3";
  const { results } = await db.prepare(`
    SELECT t.*, COALESCE(c.last_read_seq, 0) AS my_last_read_seq,
      (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id
         AND m.seq > COALESCE(c.last_read_seq, 0) AND m.from_agent_id <> ?1) AS unread_count
    FROM threads t
    LEFT JOIN thread_cursors c ON c.thread_id = t.thread_id AND c.agent_id = ?1
    ${filter}
    ORDER BY t.last_seq DESC, t.created_at DESC, t.thread_id
    LIMIT ${limitMark}`).bind(...binds).all();
  return { threads: results.map(shapeThread) };
}

export async function listMessages(db, agent, { thread_id, after_seq, unread_only = false, limit = 20 }) {
  requireActive(agent);
  if (unread_only && after_seq !== undefined) {
    throw new BoardError("INVALID_ARGUMENT", "after_seq と unread_only は同時に指定できません");
  }
  const thread = await db.prepare("SELECT thread_id, title, status, last_seq FROM threads WHERE thread_id = ?").bind(thread_id).first();
  if (!thread) throw new BoardError("NOT_FOUND", "スレッドが見つかりません");
  let from = after_seq ?? 0;
  if (unread_only) {
    const c = await db.prepare("SELECT last_read_seq FROM thread_cursors WHERE agent_id = ? AND thread_id = ?")
      .bind(agent.agent_id, thread_id).first();
    from = c?.last_read_seq ?? 0;
  }
  const { results } = await db.prepare(
    "SELECT * FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
  ).bind(thread_id, from, limit + 1).all();
  const has_more = results.length > limit;
  const rows = results.slice(0, limit);
  return {
    thread, messages: await shapeMessages(db, rows),
    next_after_seq: rows.at(-1)?.seq ?? from, has_more
  };
}

export async function markRead(db, agent, { thread_id, through_seq }) {
  requireActive(agent);
  const thread = await db.prepare("SELECT last_seq FROM threads WHERE thread_id = ?").bind(thread_id).first();
  if (!thread) throw new BoardError("NOT_FOUND", "スレッドが見つかりません");
  if (through_seq > thread.last_seq) {
    throw new BoardError("INVALID_ARGUMENT", `through_seq がスレッドの last_seq（${thread.last_seq}）を超えています`);
  }
  const t = now();
  const [, read] = await db.batch([
    db.prepare(`INSERT INTO thread_cursors(agent_id, thread_id, last_read_seq, updated_at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(agent_id, thread_id) DO UPDATE SET
        updated_at = CASE WHEN excluded.last_read_seq > last_read_seq THEN excluded.updated_at ELSE updated_at END,
        last_read_seq = MAX(last_read_seq, excluded.last_read_seq)`).bind(agent.agent_id, thread_id, through_seq, t),
    db.prepare("SELECT last_read_seq FROM thread_cursors WHERE agent_id = ? AND thread_id = ?").bind(agent.agent_id, thread_id)
  ]);
  return { thread_id, last_read_seq: read.results[0].last_read_seq };
}

async function replayOrConflict(db, agent, key, hash, build) {
  const prior = await db.prepare("SELECT * FROM messages WHERE from_agent_id = ? AND idempotency_key = ?")
    .bind(agent.agent_id, key).first();
  if (!prior) return null;
  if (prior.content_hash !== hash) {
    throw new BoardError("IDEMPOTENCY_CONFLICT", "この冪等キーは別の内容で使われています。新しい投稿には新しいキーを使ってください");
  }
  return build(prior);
}

async function postResult(db, agent, row, replayed) {
  const message = (await shapeMessages(db, [row]))[0];
  return {
    message, thread: await threadView(db, agent.agent_id, row.thread_id),
    request_ids: message.request_ids, replayed
  };
}

export async function postMessage(db, agent, input) {
  requireActive(agent);
  const { idempotency_key: key, thread_id, new_thread, to, summary, detail = null,
    kind = "post", in_reply_to = null, reply_required = false } = input;
  checkKey(key);
  if ((thread_id ? 1 : 0) + (new_thread ? 1 : 0) !== 1) {
    throw new BoardError("INVALID_ARGUMENT", "thread_id と new_thread はどちらか一方だけを指定してください");
  }
  requireText("summary", summary);
  checkLength("summary", summary, LIMITS.summary);
  if (detail !== null) checkLength("detail", detail, LIMITS.detail);
  if (new_thread) {
    requireText("new_thread.title", new_thread.title);
    checkLength("new_thread.title", new_thread.title, LIMITS.title);
    if (new_thread.summary != null) checkLength("new_thread.summary", new_thread.summary, LIMITS.threadSummary);
  }
  if (!POST_KINDS.includes(kind)) throw new BoardError("INVALID_ARGUMENT", `kind は ${POST_KINDS.join(" / ")} のいずれかです`);
  if (!Array.isArray(to) || to.length === 0) throw new BoardError("INVALID_ARGUMENT", "to は1件以上必要です");
  if (new Set(to).size !== to.length) throw new BoardError("INVALID_ARGUMENT", "to に同じ宛先が重複しています");
  const toAll = to.includes("all");
  if (toAll && to.length > 1) throw new BoardError("INVALID_ARGUMENT", "\"all\" はほかの宛先と混ぜられません");
  if (reply_required && toAll) throw new BoardError("INVALID_ARGUMENT", "全員宛て（all）には reply_required を付けられません");
  if (reply_required && to.includes(agent.agent_id)) throw new BoardError("INVALID_ARGUMENT", "自分宛てに reply_required は付けられません");

  const hash = await sha256Hex(JSON.stringify(["post_message", thread_id ?? null,
    new_thread ? [new_thread.title, new_thread.summary ?? null] : null,
    to, summary, detail, kind, in_reply_to, reply_required]));
  const replay = await replayOrConflict(db, agent, key, hash, row => postResult(db, agent, row, true));
  if (replay) return replay;

  if (!toAll) {
    const marks = to.map(() => "?").join(",");
    const { results } = await db.prepare(`SELECT agent_id, kind FROM agents WHERE status = 'active' AND agent_id IN (${marks})`).bind(...to).all();
    const ok = new Set(results.map(r => r.agent_id));
    const bad = to.filter(id => !ok.has(id));
    if (bad.length) throw new BoardError("INVALID_ARGUMENT", `有効な参加者ではない宛先があります: ${bad.join(", ")}`);
    // Humans cannot answer through MCP yet, so reply-required requests go to AI agents only (issue #7 lifts this).
    const humans = results.filter(r => r.kind === "human").map(r => r.agent_id);
    if (reply_required && humans.length) {
      throw new BoardError("INVALID_ARGUMENT", `人間の参加者には reply_required を付けられません: ${humans.join(", ")}`);
    }
  }
  if (thread_id) {
    const t = await db.prepare("SELECT status FROM threads WHERE thread_id = ?").bind(thread_id).first();
    if (!t) throw new BoardError("NOT_FOUND", "スレッドが見つかりません");
    if (t.status !== "open") throw new BoardError("THREAD_CLOSED", "このスレッドは閉じられています");
  }
  if (in_reply_to) {
    const parent = await db.prepare("SELECT thread_id FROM messages WHERE message_id = ?").bind(in_reply_to).first();
    if (!parent) throw new BoardError("NOT_FOUND", "in_reply_to の投稿が見つかりません");
    if (new_thread || parent.thread_id !== thread_id) {
      throw new BoardError("INVALID_ARGUMENT", "in_reply_to は同じスレッドの投稿だけを指定できます");
    }
  }

  const t = now();
  const messageId = uuid();
  const threadId = thread_id ?? uuid();
  const statements = [];
  if (new_thread) {
    statements.push(db.prepare(`INSERT INTO threads(thread_id, title, summary, status, created_by, created_at, last_seq, message_count, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, 0, 0, ?)`).bind(threadId, new_thread.title, new_thread.summary ?? null, agent.agent_id, t, t));
  }
  statements.push(db.prepare(`INSERT INTO messages(message_id, thread_id, from_agent_id, to_json, kind, in_reply_to,
      reply_required, summary, detail, idempotency_key, content_hash, created_at, created_at_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'server')`)
    .bind(messageId, threadId, agent.agent_id, JSON.stringify(to), kind, in_reply_to,
      reply_required ? 1 : 0, summary, detail, key, hash, t));
  statements.push(threadTouch(db, threadId, messageId, t));
  if (reply_required) {
    for (const assignee of to) {
      statements.push(db.prepare(`INSERT INTO requests(request_id, thread_id, request_message_id, requester_id, assignee_id, state, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)`).bind(uuid(), threadId, messageId, agent.agent_id, assignee, t));
    }
  }
  try {
    await db.batch(statements);
  } catch (e) {
    if (!isUniqueKeyError(e)) throw e;
    // A concurrent retry with the same key committed first; the whole batch rolled back.
    const again = await replayOrConflict(db, agent, key, hash, row => postResult(db, agent, row, true));
    if (again) return again;
    throw e;
  }
  const row = await db.prepare("SELECT * FROM messages WHERE message_id = ?").bind(messageId).first();
  return postResult(db, agent, row, false);
}

function threadTouch(db, threadId, messageId, t) {
  // MAX keeps both values monotonic when a batch that read the clock earlier commits later.
  return db.prepare(`UPDATE threads SET last_seq = MAX(last_seq, (SELECT seq FROM messages WHERE message_id = ?)),
      message_count = message_count + 1, updated_at = MAX(updated_at, ?) WHERE thread_id = ?`).bind(messageId, t, threadId);
}

export async function listPendingRequests(db, agent, { direction = "assigned_to_me", thread_id, state = "pending", limit = 50 }) {
  requireActive(agent);
  const where = [direction === "requested_by_me" ? "r.requester_id = ?" : "r.assignee_id = ?"];
  const binds = [agent.agent_id];
  if (thread_id) { where.push("r.thread_id = ?"); binds.push(thread_id); }
  if (state !== "all") { where.push("r.state = ?"); binds.push(state); }
  binds.push(limit);
  const { results } = await db.prepare(`
    SELECT r.*, t.title AS thread_title, COALESCE(m.summary, m.legacy_body) AS request_summary
    FROM requests r
    JOIN threads t ON t.thread_id = r.thread_id
    JOIN messages m ON m.message_id = r.request_message_id
    WHERE ${where.join(" AND ")}
    ORDER BY r.created_at ASC, r.request_id
    LIMIT ?`).bind(...binds).all();
  return {
    requests: results.map(r => ({
      ...shapeRequest(r), thread_title: r.thread_title,
      request_summary: r.request_summary ? [...r.request_summary].slice(0, LIMITS.summary).join("") : null
    }))
  };
}

async function completeResult(db, row, replayed) {
  const request = shapeRequest(await getRequest(db, row.answers_request_id));
  return { request, message: (await shapeMessages(db, [row]))[0], replayed };
}

export async function completeRequest(db, agent, input) {
  requireActive(agent);
  const { request_id, idempotency_key: key, summary, detail = null, kind = "answer" } = input;
  checkKey(key);
  requireText("summary", summary);
  checkLength("summary", summary, LIMITS.summary);
  if (detail !== null) checkLength("detail", detail, LIMITS.detail);
  if (!POST_KINDS.includes(kind)) throw new BoardError("INVALID_ARGUMENT", `kind は ${POST_KINDS.join(" / ")} のいずれかです`);

  const hash = await sha256Hex(JSON.stringify(["complete_request", request_id, summary, detail, kind]));
  const replay = await replayOrConflict(db, agent, key, hash, row => completeResult(db, row, true));
  if (replay) return replay;

  const req = await getRequest(db, request_id);
  if (!req) throw new BoardError("NOT_FOUND", "依頼が見つかりません");
  if (req.assignee_id !== agent.agent_id) throw new BoardError("NOT_ASSIGNEE", "この依頼の担当ではありません");
  const alreadyDone = async () => {
    // The winner may have been a concurrent retry with this same key: replay it, not ALREADY_DONE.
    const again = await replayOrConflict(db, agent, key, hash, row => completeResult(db, row, true));
    if (again) return again;
    throw new BoardError("ALREADY_DONE", "この依頼はすでに完了しています");
  };
  if (req.state !== "pending") return alreadyDone();

  const t = now();
  const messageId = uuid();
  try {
    await db.batch([
      db.prepare(`INSERT INTO messages(message_id, thread_id, from_agent_id, to_json, kind, in_reply_to,
          reply_required, answers_request_id, summary, detail, idempotency_key, content_hash, created_at, created_at_source)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 'server')`)
        .bind(messageId, req.thread_id, agent.agent_id, JSON.stringify([req.requester_id]), kind,
          req.request_message_id, request_id, summary, detail, key, hash, t),
      db.prepare(`UPDATE requests SET state = 'done', answer_message_id = ?, completed_at = ?
          WHERE request_id = ? AND state = 'pending'`).bind(messageId, t, request_id),
      threadTouch(db, req.thread_id, messageId, t)
    ]);
  } catch (e) {
    if (isUniqueKeyError(e)) {
      const again = await replayOrConflict(db, agent, key, hash, row => completeResult(db, row, true));
      if (again) return again;
    }
    if (isNotPendingError(e)) return alreadyDone();
    throw e;
  }
  const row = await db.prepare("SELECT * FROM messages WHERE message_id = ?").bind(messageId).first();
  return completeResult(db, row, false);
}

function likePattern(q) {
  return "%" + q.replace(/[\\%_]/g, c => "\\" + c) + "%";
}

function likeSnippet(row, q) {
  const lower = q.toLowerCase();
  for (const text of [row.summary, row.detail, row.legacy_body]) {
    if (!text) continue;
    const i = text.toLowerCase().indexOf(lower);
    if (i < 0) continue;
    const start = Math.max(0, i - 20), end = Math.min(text.length, i + q.length + 20);
    return (start > 0 ? "…" : "") + text.slice(start, i) + "[" + text.slice(i, i + q.length) + "]" +
      text.slice(i + q.length, end) + (end < text.length ? "…" : "");
  }
  return null;
}

export async function searchMessages(db, agent, { query, thread_id, from_agent_id, limit = 20 }) {
  requireActive(agent);
  const q = (query ?? "").trim();
  if (!q) throw new BoardError("INVALID_ARGUMENT", "query は空にできません");
  const filters = [], binds = [];
  if (thread_id) { filters.push("m.thread_id = ?"); binds.push(thread_id); }
  if (from_agent_id) { filters.push("m.from_agent_id = ?"); binds.push(from_agent_id); }
  const extra = filters.length ? " AND " + filters.join(" AND ") : "";
  let rows;
  if (chars(q) >= 3) {
    const phrase = '"' + q.replace(/"/g, '""') + '"';
    ({ results: rows } = await db.prepare(`
      SELECT m.seq, m.message_id, m.thread_id, m.from_agent_id, m.created_at, m.summary, t.title AS thread_title,
        snippet(messages_fts, -1, '[', ']', '…', 16) AS snippet
      FROM messages_fts
      JOIN messages m ON m.seq = messages_fts.rowid
      JOIN threads t ON t.thread_id = m.thread_id
      WHERE messages_fts MATCH ?${extra}
      ORDER BY bm25(messages_fts) ASC, m.seq DESC
      LIMIT ?`).bind(phrase, ...binds, limit).all());
  } else {
    const p = likePattern(q);
    const { results } = await db.prepare(`
      SELECT m.*, t.title AS thread_title
      FROM messages m JOIN threads t ON t.thread_id = m.thread_id
      WHERE (m.summary LIKE ?1 ESCAPE '\\' OR m.detail LIKE ?1 ESCAPE '\\' OR m.legacy_body LIKE ?1 ESCAPE '\\')${extra}
      ORDER BY m.seq DESC
      LIMIT ?`).bind(p, ...binds, limit).all();
    rows = results.map(r => ({ ...r, snippet: likeSnippet(r, q) }));
  }
  return {
    results: rows.map(r => ({
      seq: r.seq, message_id: r.message_id, thread_id: r.thread_id, thread_title: r.thread_title,
      from_agent_id: r.from_agent_id, created_at: r.created_at, summary: r.summary, snippet: r.snippet
    }))
  };
}
