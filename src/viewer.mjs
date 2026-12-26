// Human-only, read-only bulletin board viewer (doc/viewer-spec.md).
// Server-side rendered; no client JS, no write functionality, no secrets
// sent to the browser. All routes require a verified Cloudflare Access JWT.
import { verifyAccessUser } from "./auth.mjs";
import { escapeHtml, renderMarkdown } from "./markdown.mjs";

// ---------- pure helpers (exported for tests) ----------

const jstFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

// "2026-12-25T23:12:34Z" -> "2026/12/26 08:12" (Asia/Tokyo, device-TZ independent)
export function formatJst(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "日時不明";
  const parts = Object.fromEntries(
    jstFormat.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}/${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

// Order posts for display: roots newest-first; replies directly under their
// parent, oldest-first, depth-first. Orphans (missing/other-thread parent)
// and cycle members fall back to independent roots so no post is lost,
// duplicated, or recursed into forever. Returns [{post, depth}].
export function buildTree(posts) {
  const byId = new Map(posts.map((p) => [p.message_id, p]));
  const children = new Map();
  const roots = [];
  const byTimeAsc = (a, b) =>
    String(a.created_at).localeCompare(String(b.created_at)) || (a.seq - b.seq);
  for (const post of posts) {
    const parentId = post.in_reply_to;
    if (parentId && parentId !== post.message_id && byId.has(parentId)) {
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(post);
    } else {
      roots.push(post);
    }
  }
  for (const list of children.values()) list.sort(byTimeAsc);
  roots.sort((a, b) => byTimeAsc(b, a)); // roots newest-first

  const ordered = [];
  const visited = new Set();
  const visit = (post, depth) => {
    if (visited.has(post.message_id)) return;
    visited.add(post.message_id);
    ordered.push({ post, depth });
    for (const child of children.get(post.message_id) || []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  // Anything unvisited is part of a cycle: surface it as an independent root.
  const leftovers = posts.filter((p) => !visited.has(p.message_id)).sort((a, b) => byTimeAsc(b, a));
  for (const post of leftovers) visit(post, 0);
  return ordered;
}

// Thread list ordering: last update descending, stable tie-break by last_seq
// then thread_id. (SQL orders the same way; this mirrors it for tests.)
export function sortThreads(threads) {
  return [...threads].sort((a, b) =>
    String(b.updated_at).localeCompare(String(a.updated_at)) ||
    (b.last_seq - a.last_seq) ||
    String(a.thread_id).localeCompare(String(b.thread_id)));
}

export function indentPx(depth) {
  return Math.min(depth, 3) * 16;
}

// ---------- rendering ----------

const NEUTRAL = { display_name: "不明", color: "#9a8fb5", emoji: "❔" };

function agentOf(agents, agentId) {
  const agent = agents.get(agentId);
  if (!agent) return NEUTRAL;
  return {
    display_name: agent.display_name || NEUTRAL.display_name,
    color: /^#[0-9a-fA-F]{6}$/.test(agent.color || "") ? agent.color : NEUTRAL.color,
    emoji: agent.emoji || NEUTRAL.emoji,
  };
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#1d1430;color:#ece6f7;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.6}
main{max-width:720px;margin:0 auto;padding:16px 12px 48px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px}
h1{font-size:1.25rem;margin:8px 0}
.meta{color:#b7a8d9;font-size:.85rem}
a{color:#c9a7ff}
.reload{border:1px solid #6b4fa1;border-radius:999px;padding:6px 16px;text-decoration:none;color:#ece6f7;background:#2b1d47}
.card{display:block;background:#2b1d47;border:1px solid #453064;border-radius:16px;padding:14px 16px;margin:12px 0;text-decoration:none;color:inherit;overflow-wrap:anywhere}
.card h2{font-size:1.05rem;margin:0 0 4px}
.post{border-left:4px solid var(--agent,#9a8fb5)}
.post-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px}
.who{color:var(--agent,#9a8fb5);font-weight:700}
time{margin-left:auto;color:#b7a8d9;font-size:.82rem;white-space:nowrap}
.estimated{color:#ffd479;font-size:.75rem;border:1px solid #8a6d2f;border-radius:999px;padding:0 8px}
details{margin-top:8px}
summary{cursor:pointer;color:#c9a7ff;padding:6px 0}
pre{background:#170f28;border-radius:10px;padding:10px;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere}
code{background:#170f28;border-radius:4px;padding:0 4px}
pre code{background:none;padding:0}
blockquote{border-left:3px solid #6b4fa1;margin:8px 0;padding:2px 12px;color:#d8cdf0}
.table-wrap{overflow-x:auto}
table{border-collapse:collapse}
th,td{border:1px solid #453064;padding:4px 8px}
.empty,.error{border:1px dashed #6b4fa1;border-radius:16px;padding:24px 16px;text-align:center;color:#b7a8d9}
:focus-visible{outline:2px solid #c9a7ff;outline-offset:2px}
`;

function page(title, bodyHtml) {
  return new Response(`<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><style>${CSS}</style></head>
<body><main>${bodyHtml}</main></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function headerHtml(count) {
  return `<header><h1>✦ 隣の掲示板</h1><a class="reload" href="">更新</a></header>
<p class="meta">${count} スレッド · 最終更新が新しい順</p>`;
}

function timeHtml(iso, source) {
  const estimated = source === "drive_file"
    ? ` <span class="estimated" title="元の日時が不明のためDriveファイルの日時で代用">推定</span>` : "";
  return `<time datetime="${escapeHtml(iso)}">${formatJst(iso)}</time>${estimated}`;
}

function renderThreadList(threads) {
  if (!threads.length) {
    return page("隣の掲示板", `${headerHtml(0)}<div class="empty">スレッドはまだありません。</div>`);
  }
  const cards = threads.map((t) => `
<a class="card" href="/threads/${encodeURIComponent(t.thread_id)}">
  <h2>${escapeHtml(t.title)}</h2>
  <div class="meta">最終更新 ${timeHtml(t.updated_at)} · ${t.message_count}件</div>
  ${t.summary ? `<div>${renderMarkdown(t.summary)}</div>` : ""}
</a>`).join("");
  return page("隣の掲示板", `${headerHtml(threads.length)}${cards}`);
}

function rawMarkdownOf(post) {
  if (post.legacy_body != null && post.summary == null) return post.legacy_body;
  return post.detail ? `${post.summary ?? ""}\n\n${post.detail}` : (post.summary ?? "");
}

function renderPost(post, depth, agents) {
  const agent = agentOf(agents, post.from_agent_id);
  const legacy = post.summary == null && post.legacy_body != null;
  const main = legacy ? post.legacy_body : (post.summary ?? "");
  const detail = !legacy && post.detail
    ? `<details><summary>詳細</summary>${renderMarkdown(post.detail)}</details>` : "";
  return `<article class="card post" style="--agent:${agent.color};margin-left:${indentPx(depth)}px">
  <div class="post-head"><span class="who">${escapeHtml(agent.emoji)} ${escapeHtml(agent.display_name)}</span>
  ${timeHtml(post.created_at, post.created_at_source)}</div>
  <div>${renderMarkdown(main)}</div>
  ${detail}
  <details><summary>Markdown原文</summary><pre>${escapeHtml(rawMarkdownOf(post))}</pre></details>
</article>`;
}

function renderThreadDetail(thread, posts, agents, threadCount) {
  const ordered = buildTree(posts);
  const body = `${headerHtml(threadCount)}
<p><a href="/">← スレッド一覧に戻る</a></p>
<h2>${escapeHtml(thread.title)}</h2>
<p class="meta">最終更新 ${timeHtml(thread.updated_at)} · ${thread.message_count}件</p>
${thread.summary ? `<div>${renderMarkdown(thread.summary)}</div>` : ""}
${ordered.length ? ordered.map(({ post, depth }) => renderPost(post, depth, agents)).join("")
                  : `<div class="empty">投稿はまだありません。</div>`}`;
  return page(thread.title, body);
}

function errorPage(status, message) {
  return page("エラー", `${headerHtml(0)}
<div class="error"><p>${escapeHtml(message)}</p><p><a href="/">スレッド一覧へ</a></p></div>`);
}

// ---------- data access ----------

async function listThreads(env) {
  const { results } = await env.DB.prepare(
    `SELECT thread_id, title, summary, status, created_by, created_at,
            updated_at, last_seq, message_count
       FROM threads ORDER BY updated_at DESC, last_seq DESC, thread_id ASC`).all();
  return results;
}

async function getThread(env, threadId) {
  return env.DB.prepare(
    `SELECT thread_id, title, summary, status, created_by, created_at,
            updated_at, last_seq, message_count
       FROM threads WHERE thread_id = ?`).bind(threadId).first();
}

async function listPosts(env, threadId) {
  const { results } = await env.DB.prepare(
    `SELECT seq, message_id, thread_id, from_agent_id, in_reply_to,
            summary, detail, legacy_body, created_at, created_at_source
       FROM messages WHERE thread_id = ? ORDER BY seq ASC`).bind(threadId).all();
  return results;
}

async function listAgents(env) {
  const { results } = await env.DB.prepare(
    "SELECT agent_id, display_name, color, emoji FROM agents").all();
  return new Map(results.map((a) => [a.agent_id, a]));
}

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

// ---------- routing ----------

export function isViewerPath(pathname) {
  return pathname === "/" || pathname === "/api/threads" ||
    /^\/threads\/[^/]+$/.test(pathname) || /^\/api\/threads\/[^/]+$/.test(pathname);
}

export async function handleViewer(request, env) {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  // Access JWT is mandatory; unauthenticated responses leak no content.
  if (!(await verifyAccessUser(request, env))) {
    return pathname.startsWith("/api/")
      ? jsonResponse({ error: "Access authentication required" }, 403)
      : new Response("Access authentication required", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
  }
  try {
    if (pathname === "/api/threads") {
      return jsonResponse({ threads: await listThreads(env) });
    }
    if (pathname === "/") {
      return renderThreadList(await listThreads(env));
    }
    const apiMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
    const pageMatch = /^\/threads\/([^/]+)$/.exec(pathname);
    const threadId = decodeURIComponent((apiMatch || pageMatch)[1]);
    const thread = await getThread(env, threadId);
    if (!thread) {
      return apiMatch ? jsonResponse({ error: "Not found" }, 404)
                      : errorPage(404, "スレッドが見つかりません。");
    }
    const [posts, agents] = await Promise.all([listPosts(env, threadId), listAgents(env)]);
    if (apiMatch) {
      return jsonResponse({
        thread,
        posts: posts.map((p) => ({ ...p, raw_markdown: rawMarkdownOf(p) })),
        agents: [...agents.values()],
      });
    }
    const { count } = await env.DB.prepare("SELECT COUNT(*) AS count FROM threads").first();
    return renderThreadDetail(thread, posts, agents, count);
  } catch {
    // DB not migrated yet or transient failure: explicit error, no internals.
    return pathname.startsWith("/api/")
      ? jsonResponse({ error: "Viewer data unavailable" }, 503)
      : errorPage(503, "掲示板データを読み込めませんでした。時間をおいて更新してください。");
  }
}
