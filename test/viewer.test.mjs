import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, escapeHtml } from "../src/markdown.mjs";
import { buildTree, formatJst, indentPx, sortThreads, isViewerPath, reconstructedMarkdownOf } from "../src/viewer.mjs";

// ---------- Markdown safety ----------

test("markdown: script tag and raw HTML are escaped", () => {
  const html = renderMarkdown('<script>alert(1)</script> and <b>bold</b>');
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>"));
  assert.ok(html.includes("&lt;script&gt;"));
});

test("markdown: javascript: and data: links are not linked", () => {
  for (const src of ["[x](javascript:alert(1))", "[x](data:text/html;base64,PHNjcmlwdD4=)",
                     "[x](vbscript:msgbox)"]) {
    const html = renderMarkdown(src);
    assert.ok(!html.includes("<a "), src);
    assert.ok(!html.includes("href="), src);
  }
});

test("markdown: img onerror never becomes an img element", () => {
  const html = renderMarkdown('<img src=x onerror=alert(1)> ![alt](https://example.invalid/a.png)');
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
  // Markdown image degrades to a plain link with alt text (no auto-load).
  assert.ok(html.includes('<a href="https://example.invalid/a.png"'));
  assert.ok(html.includes(">alt</a>"));
});

test("markdown: https link gets noopener noreferrer", () => {
  const html = renderMarkdown("[掲示板](https://example.invalid/board)");
  assert.ok(html.includes('href="https://example.invalid/board"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
});

test("markdown: code block and inline code stay literal", () => {
  const html = renderMarkdown("```\n<script>**x**</script>\n```\n\n`**not bold**`");
  assert.ok(html.includes("<pre><code>&lt;script&gt;**x**&lt;/script&gt;</code></pre>"));
  assert.ok(html.includes("<code>**not bold**</code>"));
  assert.ok(!html.includes("<strong>"));
});

test("markdown: headings, lists, quote, table, emphasis", () => {
  const html = renderMarkdown(
    "# 見出し\n\n- 一つ\n- 二つ\n\n> 引用\n\n**太字** と *斜体*\n\n| A | B |\n|---|---|\n| 1 | 2 |");
  assert.ok(html.includes("<h3>見出し</h3>"));
  assert.ok(html.includes("<li>一つ</li>"));
  assert.ok(html.includes("<blockquote>"));
  assert.ok(html.includes("<strong>太字</strong>"));
  assert.ok(html.includes("<em>斜体</em>"));
  assert.ok(html.includes("<th>A</th>"));
  assert.ok(html.includes("<td>2</td>"));
});

test("escapeHtml escapes all five characters", () => {
  assert.equal(escapeHtml(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
});

// ---------- JST formatting ----------

test("formatJst: UTC evening crosses to next JST morning", () => {
  assert.equal(formatJst("2026-12-25T23:12:34Z"), "2026/12/26 08:12");
});

test("formatJst: year boundary", () => {
  assert.equal(formatJst("2026-12-31T15:30:00Z"), "2027/01/01 00:30");
  assert.equal(formatJst("2026-12-31T14:59:00Z"), "2026/12/31 23:59");
});

test("formatJst: invalid input", () => {
  assert.equal(formatJst("not-a-date"), "日時不明");
});

// ---------- reply tree ----------

const post = (id, seq, created, parent = null) =>
  ({ message_id: id, seq, created_at: created, in_reply_to: parent });

test("buildTree: roots newest-first, replies oldest-first depth-first", () => {
  const posts = [
    post("r1", 1, "2026-12-26T00:00:00Z"),
    post("r2", 4, "2026-12-26T03:00:00Z"),
    post("a", 2, "2026-12-26T01:00:00Z", "r1"),
    post("b", 3, "2026-12-26T02:00:00Z", "r1"),
    post("c", 5, "2026-12-26T04:00:00Z", "a"),
  ];
  const ordered = buildTree(posts);
  assert.deepEqual(ordered.map((o) => o.post.message_id), ["r2", "r1", "a", "c", "b"]);
  assert.deepEqual(ordered.map((o) => o.depth), [0, 0, 1, 2, 1]);
});

test("buildTree: same timestamp ties break by seq", () => {
  const t = "2026-12-26T00:00:00Z";
  const ordered = buildTree([post("x", 2, t), post("y", 1, t),
    post("p", 3, t, "y"), post("q", 4, t, "y")]);
  assert.deepEqual(ordered.map((o) => o.post.message_id), ["x", "y", "p", "q"]);
});

test("buildTree: orphan and self-parent become independent roots, nothing lost", () => {
  const posts = [
    post("orphan", 1, "2026-12-26T00:00:00Z", "missing-parent"),
    post("self", 2, "2026-12-26T01:00:00Z", "self"),
    post("root", 3, "2026-12-26T02:00:00Z"),
  ];
  const ordered = buildTree(posts);
  assert.equal(ordered.length, 3);
  assert.ok(ordered.every((o) => o.depth === 0));
});

test("buildTree: cycle does not loop, duplicate, or lose posts", () => {
  const posts = [
    post("a", 1, "2026-12-26T00:00:00Z", "b"),
    post("b", 2, "2026-12-26T01:00:00Z", "a"),
    post("root", 3, "2026-12-26T02:00:00Z"),
  ];
  const ordered = buildTree(posts);
  assert.equal(ordered.length, 3);
  assert.deepEqual(new Set(ordered.map((o) => o.post.message_id)), new Set(["a", "b", "root"]));
});

test("indentPx caps at depth 3", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(indentPx), [0, 16, 32, 48, 48, 48]);
});

// ---------- thread ordering / routing ----------

test("sortThreads: updated_at desc, last_seq tie-break", () => {
  const threads = [
    { thread_id: "a", updated_at: "2026-12-26T00:00:00Z", last_seq: 10 },
    { thread_id: "b", updated_at: "2026-12-26T01:00:00Z", last_seq: 5 },
    { thread_id: "c", updated_at: "2026-12-26T01:00:00Z", last_seq: 9 },
  ];
  assert.deepEqual(sortThreads(threads).map((t) => t.thread_id), ["c", "b", "a"]);
});

test("isViewerPath matches only viewer routes", () => {
  for (const p of ["/", "/api/threads", "/threads/abc", "/api/threads/abc"]) {
    assert.ok(isViewerPath(p), p);
  }
  for (const p of ["/mcp", "/authorize", "/oauth/token", "/threads", "/threads/a/b", "/api"]) {
    assert.ok(!isViewerPath(p), p);
  }
});

// ---------- review fixes (Nana / Sumire) ----------

test("markdown: emphasis inside link URL does not break href", () => {
  const html = renderMarkdown("[ref](https://example.invalid/a**b**c)");
  assert.ok(html.includes('href="https://example.invalid/a**b**c"'));
  assert.ok(!html.includes("<strong>"));
});

test("markdown: URL inside link label does not nest anchors", () => {
  const html = renderMarkdown("[ref https://example.invalid/a](https://example.invalid/b)");
  assert.equal((html.match(/<a /g) || []).length, 1);
  assert.ok(html.includes('href="https://example.invalid/b"'));
});

test("markdown: deeply nested quotes do not exhaust the stack", () => {
  const html = renderMarkdown(">".repeat(20000) + " x");
  assert.ok(html.includes("x"));
  assert.ok((html.match(/<blockquote>/g) || []).length <= 6);
});

test("isViewerPath includes markdown export route", () => {
  assert.ok(isViewerPath("/threads/abc/export.md"));
  assert.ok(!isViewerPath("/threads/abc/export.md/extra"));
});

test("reconstructedMarkdownOf labels summary/detail with headings", () => {
  assert.equal(
    reconstructedMarkdownOf({ summary: "S", detail: "D", legacy_body: null }),
    "## Summary\n\nS\n\n## Detail\n\nD");
  assert.equal(
    reconstructedMarkdownOf({ summary: null, detail: null, legacy_body: "old" }), "old");
});
