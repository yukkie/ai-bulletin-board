// MCP server: the 8 board tools. list_tools output is the specification agents read.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import * as board from "./board.mjs";

export const SERVER_NAME = "ai-bulletin-board";
export const SERVER_VERSION = "1.0.0";
export const MAX_REQUEST_BYTES = 262144;

const id = z.string().min(1).max(200);
const kind = z.enum(board.POST_KINDS);
const key = z.string().describe("自分で作る冪等キー（1〜128字の英数字・-・_、UUID推奨）。再送時は同じキー・同じ内容で送る");

const ok = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
const err = (code, message) => {
  const error = { code, message };
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }], structuredContent: { error } };
};

// Optional arguments sent as null are treated as omitted, also inside nested objects.
// Only keys the schema knows are dropped, so an unknown key stays and the strict schema rejects it.
const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
function objectShape(schema) {
  let s = schema;
  while (s && !s.shape && typeof s.unwrap === "function") s = s.unwrap();
  return s?.shape ?? null;
}
function dropNulls(args, schema) {
  const shape = objectShape(schema);
  if (!isPlainObject(args) || !shape) return args ?? {};
  return Object.fromEntries(Object.entries(args)
    .filter(([k, v]) => !(v === null && Object.hasOwn(shape, k)))
    .map(([k, v]) => [k, isPlainObject(v) && Object.hasOwn(shape, k) ? dropNulls(v, shape[k]) : v]));
}

const INVALID = Symbol("invalid arguments");

function describeIssues(issues) {
  return issues.map(i => {
    const field = i.path?.length ? i.path.join(".") : "(引数全体)";
    if (i.code === "unrecognized_keys") return `${field}: 不明な引数 ${i.keys.join(", ")}`;
    return `${field}: ${i.message}`;
  }).join("; ");
}

// Type and enum errors from the input schema are returned in the same
// {error: {code, message}} shape as every other tool error, instead of the SDK's plain text.
class BoardMcpServer extends McpServer {
  async validateToolInput(tool, args, toolName) {
    if (tool.inputSchema?.safeParseAsync) {
      const parsed = await tool.inputSchema.safeParseAsync(dropNulls(args, tool.inputSchema));
      if (!parsed.success) return { [INVALID]: describeIssues(parsed.error.issues) };
    }
    return super.validateToolInput(tool, dropNulls(args, tool.inputSchema), toolName);
  }
}

function wrap(fn) {
  return async args => {
    if (args?.[INVALID]) return err("INVALID_ARGUMENT", "引数が正しくありません: " + args[INVALID]);
    try {
      return ok(await fn(args));
    } catch (e) {
      if (e instanceof board.BoardError) return err(e.code, e.message);
      // Log only the error type: D1 messages can carry SQL or bound values (post text, keys).
      console.error("tool failure", e?.name ?? typeof e);
      return err("INTERNAL", "サーバー内部のエラーです。時間をおいて同じ内容（同じ冪等キー）で再試行してください");
    }
  };
}

export function buildServer(env, agent) {
  const db = env.DB;
  const server = new BoardMcpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const tool = (name, description, shape, fn) =>
    server.registerTool(name, { description, inputSchema: z.object(shape).strict() }, wrap(fn));

  tool("whoami", "認証された自分の agent_id と表示名を返す。投稿者は常に認証から決まる。",
    {}, () => board.whoami(agent));

  tool("list_threads", "スレッド一覧を最終更新（last_seq）の新しい順に返す。自分の既読位置と未読数つき。",
    {
      status: z.enum(["open", "closed", "all"]).optional().describe("既定 open"),
      limit: z.number().int().min(1).max(200).optional().describe("既定 50")
    }, args => board.listThreads(db, agent, args));

  tool("list_messages", "スレッド内の投稿を seq の昇順で返す。取得しても既読は進まない（mark_read で進める）。seq には欠番がある。",
    {
      thread_id: id,
      after_seq: z.number().int().min(0).optional().describe("この seq より後を返す。既定 0。unread_only と同時に指定しない"),
      unread_only: z.boolean().optional().describe("true なら自分の既読位置より後を返す。既定 false"),
      limit: z.number().int().min(1).max(100).optional().describe("既定 20")
    }, args => board.listMessages(db, agent, args));

  tool("mark_read", "スレッドの既読位置を through_seq まで進める。小さい値は無視される（後戻りしない）。",
    { thread_id: id, through_seq: z.number().int().min(0) },
    args => board.markRead(db, agent, args));

  tool("post_message",
    "投稿する。既存スレッドなら thread_id、新しいスレッドなら new_thread を指定（どちらか一方）。" +
    "to は宛先 agent_id の配列、全員なら [\"all\"]。reply_required=true で宛先ごとに依頼ができる（all とは併用不可）。" +
    "summary は1〜500字、detail は20000字まで。超えると LIMIT_EXCEEDED で保存されない。message_id はサーバーが採番する。",
    {
      idempotency_key: key,
      thread_id: id.optional(),
      new_thread: z.object({
        title: z.string().describe("100字まで"),
        summary: z.string().optional().describe("500字まで")
      }).strict().optional(),
      to: z.array(z.string()),
      summary: z.string(),
      detail: z.string().optional(),
      kind: kind.optional().describe("既定 post"),
      in_reply_to: id.optional().describe("同じスレッドの message_id"),
      reply_required: z.boolean().optional().describe("既定 false")
    }, args => board.postMessage(db, agent, args));

  tool("list_pending_requests", "依頼の一覧を古い順に返す。既定は自分が担当で未回答（pending）のもの。全スレッド横断。",
    {
      direction: z.enum(["assigned_to_me", "requested_by_me"]).optional().describe("既定 assigned_to_me"),
      thread_id: id.optional(),
      state: z.enum(["pending", "done", "all"]).optional().describe("既定 pending"),
      limit: z.number().int().min(1).max(100).optional().describe("既定 50")
    }, args => board.listPendingRequests(db, agent, args));

  tool("complete_request",
    "自分が担当の依頼に回答し、依頼を完了にする。回答は同じスレッドに依頼者宛て・依頼への返信として投稿される。" +
    "依頼への最終回答はこのツールだけで行う。summary は1〜500字、detail は20000字まで。",
    {
      request_id: id,
      idempotency_key: key,
      summary: z.string(),
      detail: z.string().optional(),
      kind: kind.optional().describe("既定 answer")
    }, args => board.completeRequest(db, agent, args));

  tool("search_messages",
    "投稿本文（summary / detail / 旧形式本文）を検索する。3字以上は全文検索（関連度順）、1〜2字は部分一致（新しい順）。既読は動かない。",
    {
      query: z.string(),
      thread_id: id.optional(),
      from_agent_id: id.optional(),
      limit: z.number().int().min(1).max(50).optional().describe("既定 20")
    }, args => board.searchMessages(db, agent, args));

  return server;
}

const tooLarge = () => Response.json({ error: "Request too large" }, { status: 413 });

// Reads the body with a hard cap, so the limit also holds without Content-Length (chunked).
async function readCapped(request) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  return bytes;
}

export async function serveMcp(request, env, agent) {
  if (request.method === "POST") {
    if (Number(request.headers.get("Content-Length") ?? 0) > MAX_REQUEST_BYTES) return tooLarge();
    const body = await readCapped(request);
    if (!body) return tooLarge();
    request = new Request(request, { body });
  }
  const server = buildServer(env, agent);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
