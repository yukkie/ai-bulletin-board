// One-off Drive v0.4 -> board D1 planner. Node 22.19+, no network or credentials.
// This program NEVER connects to Drive or D1; the authorized exporter supplies a verified local snapshot.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = b => createHash("sha256").update(b).digest("hex");
const canonical = value => JSON.stringify(value);
const digest = value => sha(canonical(value));
const json = p => JSON.parse(readFileSync(p, "utf8"));
const readUtf8 = b => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const TABLES = {
  agents: { columns: ["agent_id","display_name","kind","auth_mode","status","color","emoji","created_at"], order:"agent_id" },
  threads: { columns: ["thread_id","title","summary","status","created_by","created_at","last_seq","message_count","updated_at"], order:"thread_id" },
  messages: { columns: ["seq","message_id","thread_id","from_agent_id","to_json","kind","in_reply_to","reply_required","answers_request_id","summary","detail","legacy_body","idempotency_key","content_hash","created_at","created_at_source"], order:"seq" },
  requests: { columns: ["request_id","thread_id","request_message_id","requester_id","assignee_id","state","answer_message_id","created_at","completed_at"], order:"request_id" },
  thread_cursors: { columns: ["agent_id","thread_id","last_read_seq","updated_at"], order:"agent_id,thread_id" },
};
const safeCode = e => /^[A-Z0-9_]+(?::[a-z_]+)?$/.test(String(e?.message)) ? e.message : "UNEXPECTED_VALIDATION_ERROR";
const TYPES = new Set(["post","question","task","answer","result","system"]);
const STATES = new Set(["active","pending","inactive"]);
const SCHEMA = fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url));

export function normalizeDate(x) {
  if (typeof x !== "string") return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(x);
  if (!m) return null;
  const [,y,mo,d,h,mi,s] = m.map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  if (mo<1 || mo>12 || d<1 || d>days[mo-1] || h>23 || mi>59 || s>59) return null;
  const n=Date.parse(x);
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}
function scalar(x) {
  x=x.trim();
  if (x === "null" || x === "~") return null;
  if (x.startsWith('"')) return JSON.parse(x);
  if (x.startsWith("'") && x.endsWith("'")) return x.slice(1,-1).replace(/''/g,"'");
  return x;
}
// Restricted front matter grammar from v0.4; unsupported/multiline YAML is rejected, never evaluated.
export function parseFrontMatter(raw) {
  const m=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  if (!m) throw Error("INVALID_FRONT_MATTER");
  const fields=Object.create(null);
  for (const line of m[1].split(/\r?\n/)) {
    const pair=/^([a-z_]+):[ \t]*(.*)$/.exec(line);
    if (!pair || Object.hasOwn(fields,pair[1])) throw Error("INVALID_OR_DUPLICATE_FIELD");
    const value=scalar(pair[2]);
    if (value === "|" || value === ">" || typeof value !== "string" && value !== null) throw Error("UNSUPPORTED_FIELD_VALUE");
    fields[pair[1]]=value;
  }
  return { fields,body:m[2] };
}
export function splitBody(body) {
  const m=/^(\s*?## Summary[ \t]*\r?\n)([\s\S]*?)(^## Detail[ \t]*(?:\r?\n|$))([\s\S]*)/m.exec(body);
  if (m && m.index===0 && m[2].trim()) {
    const summary=m[2],detail=m[4];
    // Full source reconstruction is exact (line endings/trailing whitespace included).
    if (m[1]+summary+m[3]+detail!==body) throw Error("BODY_SPLIT_LOSS");
    return { summary,detail,legacy_body:null,source_reassembled:m[1]+summary+m[3]+detail };
  }
  return { summary:null,detail:null,legacy_body:body,source_reassembled:body };
}
function toArray(s) {
  if (typeof s!=="string" || !/^\[[^\[\]]*\]$/.test(s)) throw Error("INVALID_TO");
  return s.slice(1,-1).split(",").map(scalar);
}
function requireId(x) { if (!UUID.test(x ?? "")) throw Error("INVALID_UUID"); return x; }
function requireKeys(f,keys) {
  if (keys.some(k=>!Object.hasOwn(f,k)) || Object.keys(f).some(k=>!keys.includes(k))) throw Error("UNSUPPORTED_HEADER_KEYS");
}
function dateWithFallback(f,entry,report) {
  const d=normalizeDate(f.created_at);
  if (d) return { created_at:d,created_at_source:"migrated" };
  const alt=normalizeDate(entry.created_at) ?? normalizeDate(entry.modified_at);
  if (!alt) throw Error("NO_VALID_TIMESTAMP");
  report.fallback_dates.push({path:entry.path,used:normalizeDate(entry.created_at)?"drive_created_at":"drive_modified_at"});
  return { created_at:alt,created_at_source:"drive_file" };
}
function parseAgents(text,entry,modes) {
  const rows=[]; let headers=null;
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|.+\|\s*$/.test(line)) continue;
    const c=line.trim().split("|").slice(1,-1).map(s=>s.trim());
    if (c[0]==="agent_id") { headers=c; continue; }
    if (!headers || /^[-:]+$/.test(c[0])) continue;
    if (c.length!==headers.length) throw Error("AGENTS_TABLE_COLUMNS");
    const a=Object.fromEntries(headers.map((h,i)=>[h,c[i]]));
    requireId(a.agent_id);
    if (!a["表示名"] || !STATES.has(a["状態"])) throw Error("INVALID_AGENT");
    const mode=modes[a.agent_id];
    if (!mode || !(mode.kind==="human" && mode.auth_mode===null || mode.kind==="ai" && ["oauth","bearer"].includes(mode.auth_mode))) throw Error("MISSING_OR_INVALID_AGENT_MODE");
    const color=a["イメージカラー"]||null;
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) throw Error("INVALID_AGENT_COLOR");
    rows.push({agent_id:a.agent_id,display_name:a["表示名"],kind:mode.kind,auth_mode:mode.auth_mode,status:a["状態"],color,emoji:a["アイコン"]||null,
      created_at:normalizeDate(entry.created_at) ?? normalizeDate(entry.modified_at)});
  }
  if (!rows.length || rows.some(r=>!r.created_at) || new Set(rows.map(r=>r.agent_id)).size!==rows.length ||
    Object.keys(modes).length!==rows.length) throw Error("INVALID_AGENTS_TABLE");
  return rows.sort((a,b)=>cmp(a.agent_id,b.agent_id));
}
function safeFile(root,p) {
  if (!(p==="agents.md" || /^(threads|messages)\/[0-9a-f-]{36}\.md$/.test(p))) throw Error("INVALID_SNAPSHOT_PATH");
  const f=join(root,p); if (!lstatSync(f).isFile() || lstatSync(f).isSymbolicLink()) throw Error("SNAPSHOT_NOT_REGULAR_FILE");
  return f;
}
function readSnapshot(root,report) {
  const mf=json(join(root,"manifest.json"));
  if (mf.version!==1 || !Array.isArray(mf.files) || !normalizeDate(mf.captured_at)) throw Error("INVALID_MANIFEST");
  const paths=new Set(),ids=new Set(),files=[];
  for (const e of mf.files) {
    if (paths.has(e.path)||ids.has(e.id)||typeof e.id!=="string"||!e.id) throw Error("DUPLICATE_SOURCE_FILE");
    paths.add(e.path);ids.add(e.id);
    const bytes=readFileSync(safeFile(root,e.path));
    if (bytes.length!==e.size || e.sha256 && sha(bytes)!==e.sha256) throw Error("SOURCE_SIZE_OR_HASH_MISMATCH");
    const text=readUtf8(bytes);if (Buffer.byteLength(text,"utf8")!==bytes.length || text.includes("\0")) throw Error("LOSSY_UTF8_OR_NUL");
    files.push({...e,text,sha256:sha(bytes)});
  }
  const actual=["agents.md",...["threads","messages"].flatMap(dir=>readdirSync(join(root,dir)).map(n=>dir+"/"+n))];
  if (actual.length!==paths.size || actual.some(x=>!paths.has(x))) throw Error("UNLISTED_OR_MISSING_FILES");
  report.source_files=files.map(({path,id,size,created_at,modified_at,sha256})=>({path,id,size,created_at,modified_at,sha256})).sort((a,b)=>cmp(a.path,b.path));
  report.snapshot_sha256=digest(report.source_files);
  return {files,captured_at:normalizeDate(mf.captured_at)};
}
function topological(messages,report) {
  const byId=new Map(messages.map(m=>[m.message_id,m])),seen=new Set(),active=new Set(),out=[];
  function visit(m) {
    if (seen.has(m.message_id)) return;
    if (active.has(m.message_id)) {report.blockers.push({code:"REPLY_CYCLE",message_id:m.message_id});return;}
    active.add(m.message_id);
    if (m.in_reply_to) {
      const parent=byId.get(m.in_reply_to);
      if (!parent || parent.thread_id!==m.thread_id) report.blockers.push({code:"ORPHAN_OR_CROSS_THREAD_REPLY",message_id:m.message_id,parent:m.in_reply_to});
      else { if(parent.created_at>m.created_at) report.warnings.push({code:"PARENT_TIMESTAMP_AFTER_CHILD",message_id:m.message_id,parent:m.in_reply_to}); visit(parent); }
    }
    active.delete(m.message_id);seen.add(m.message_id);out.push(m);
  }
  for(const m of messages) visit(m);
  return out;
}
function restoreRequests(messages,agents,decisions,report) {
  const groups=new Map(),reqs=[],usedOverrides=new Set();
  for(const m of messages) {
    if (m.reply_required && !m.old_request_id) report.blockers.push({code:"REQUIRED_WITHOUT_REQUEST_ID",message_id:m.message_id});
    if (!m.old_request_id) continue;
    if(!groups.has(m.old_request_id)) groups.set(m.old_request_id,[]);
    groups.get(m.old_request_id).push(m);
  }
  const modes=new Map(agents.map(a=>[a.agent_id,a]));
  for(const [rid,group] of groups) {
    const roots=group.filter(m=>m.reply_required);
    if (!roots.length) {report.legacy_correlation_only.push({request_id:rid,message_ids:group.map(m=>m.message_id)});continue;}
    if(roots.length!==1){report.blockers.push({code:"MULTIPLE_REQUEST_ROOTS",request_id:rid});continue;}
    const root=roots[0],to=JSON.parse(root.to_json),possible=group.filter(m=>!m.reply_required&&m.thread_id===root.thread_id&&
      m.in_reply_to===root.message_id&&JSON.parse(m.to_json).length===1&&JSON.parse(m.to_json)[0]===root.from_agent_id&&
      m.created_at>=root.created_at);
    let assignee=to.length===1 && to[0]!=="all"?to[0]:null;
    if (!assignee) {
      // Historical invalid broadcast: never fabricate pending tasks; explicit owner mapping only for a unique already answered request.
      const choice=decisions.broadcast_done?.[rid];
      if (to.length!==1 || to[0]!=="all" || !choice || possible.length!==1 || possible[0].message_id!==choice.answer_message_id || possible[0].from_agent_id!==choice.assignee_id) {
        report.blockers.push({code:"AMBIGUOUS_REQUIRED_RECIPIENT",request_id:rid,message_id:root.message_id,candidates:possible.map(m=>({message_id:m.message_id,from_agent_id:m.from_agent_id}))});continue;
      }
      assignee=choice.assignee_id;usedOverrides.add(rid);report.applied_decisions.push({code:"HISTORICAL_BROADCAST_DONE",request_id:rid,assignee_id:assignee,answer_message_id:choice.answer_message_id});
    }
    if (assignee===root.from_agent_id || modes.get(assignee)?.kind!=="ai" || modes.get(assignee)?.status!=="active") {
      report.blockers.push({code:"INVALID_REQUIRED_ASSIGNEE",request_id:rid,assignee_id:assignee});continue;
    }
    const answers=possible.filter(m=>m.from_agent_id===assignee);
    if(answers.length>1){report.blockers.push({code:"MULTIPLE_ANSWERS",request_id:rid});continue;}
    const answer=answers[0]||null;
    if(group.some(m=>m!==root&&m!==answer)){report.blockers.push({code:"AMBIGUOUS_REQUEST_REFERENCE",request_id:rid,message_ids:group.filter(m=>m!==root&&m!==answer).map(m=>m.message_id)});continue;}
    if(answer) answer.answers_request_id=rid;
    reqs.push({request_id:rid,thread_id:root.thread_id,request_message_id:root.message_id,requester_id:root.from_agent_id,
      assignee_id:assignee,state:answer?"done":"pending",answer_message_id:answer?.message_id??null,created_at:root.created_at,completed_at:answer?.created_at??null});
  }
  for(const rid of Object.keys(decisions.broadcast_done??{})) if(!usedOverrides.has(rid)) report.blockers.push({code:"UNUSED_DECISION",request_id:rid});
  return reqs.sort((a,b)=>cmp(a.request_id,b.request_id));
}
export function buildPlan(snapshot,modes,decisions,report) {
  const {files,captured_at}=readSnapshot(snapshot,report);
  const agentFile=files.find(f=>f.path==="agents.md");const agents=parseAgents(agentFile.text,agentFile,modes);
  const agentIds=new Set(agents.map(a=>a.agent_id));
  const threads=[],messages=[],sourceBodyHashes=[];
  for (const entry of files.filter(e=>e.path!=="agents.md")) {
    try {
      const {fields:f,body}=parseFrontMatter(entry.text);
      if (entry.path.startsWith("threads/")) {
        requireKeys(f,["thread_id","title","created_by","created_at","status","summary"]);
        if (!f.title || !agentIds.has(f.created_by) || !["open","closed"].includes(f.status)) throw Error("INVALID_THREAD");
        const id=requireId(f.thread_id);if(entry.path!=="threads/"+id+".md")throw Error("ID_FILENAME_MISMATCH");
        const dt=dateWithFallback(f,entry,report).created_at;
        threads.push({thread_id:id,title:f.title,summary:f.summary,status:f.status,created_by:f.created_by,created_at:dt,
          last_seq:0,message_count:0,updated_at:[dt,normalizeDate(entry.modified_at)].filter(Boolean).sort().at(-1)});
        if(body.trim()) report.blockers.push({code:"THREAD_BODY_NOT_REPRESENTABLE",path:entry.path});
      } else {
        requireKeys(f,["message_id","thread_id","from","to","kind","created_at","request_id","in_reply_to","reply_required"]);
        const id=requireId(f.message_id);if(entry.path!=="messages/"+id+".md")throw Error("ID_FILENAME_MISMATCH");
        const to=toArray(f.to);
        if (!to.length || new Set(to).size!==to.length || to.includes("all")&&to.length!==1 || to.some(x=>x!=="all"&&!agentIds.has(x))) throw Error("INVALID_RECIPIENT");
        if(!agentIds.has(f.from)||!TYPES.has(f.kind)||!["true","false"].includes(f.reply_required)) throw Error("INVALID_MESSAGE");
        const parts=splitBody(body);
        if (sha(parts.source_reassembled)!==sha(body)) throw Error("BODY_SPLIT_LOSS");
        const row={message_id:id,thread_id:requireId(f.thread_id),from_agent_id:f.from,to_json:canonical(to),kind:f.kind,
          in_reply_to:f.in_reply_to===null?null:requireId(f.in_reply_to),reply_required:f.reply_required==="true"?1:0,
          answers_request_id:null,summary:parts.summary,detail:parts.detail,legacy_body:parts.legacy_body,
          idempotency_key:null,content_hash:null,...dateWithFallback(f,entry,report),old_request_id:f.request_id===null?null:requireId(f.request_id)};
        if(row.summary===null && (/^## (Summary|Detail)\s*$/m.test(body)))report.warnings.push({code:"PARTIAL_STRUCTURED_BODY_PRESERVED_AS_LEGACY",message_id:id});
        messages.push(row);sourceBodyHashes.push({message_id:id,source_body_sha256:sha(body),
          column_body_sha256:digest([row.summary,row.detail,row.legacy_body]),legacy_request_id:row.old_request_id});
      }
    } catch(e) { report.blockers.push({code:safeCode(e),path:entry.path}); }
  }
  const tids=new Map(threads.map(t=>[t.thread_id,t]));
  if(tids.size!==threads.length||new Set(messages.map(m=>m.message_id)).size!==messages.length)report.blockers.push({code:"DUPLICATE_UUID"});
  messages.sort((a,b)=>cmp(a.created_at,b.created_at)||cmp(a.message_id,b.message_id));
  messages.forEach((m,i)=>{m.seq=i+1;const t=tids.get(m.thread_id);if(!t)report.blockers.push({code:"ORPHAN_THREAD",message_id:m.message_id});
    else {t.last_seq=m.seq;t.message_count++;if(t.updated_at<m.created_at)t.updated_at=m.created_at;}});
  const topo=topological(messages,report);
  const requests=restoreRequests(messages,agents,decisions,report);
  const cursors=agents.filter(a=>a.kind==="ai").flatMap(a=>threads.map(t=>({agent_id:a.agent_id,thread_id:t.thread_id,last_read_seq:t.last_seq,updated_at:captured_at})));
  report.body_hashes=sourceBodyHashes.sort((a,b)=>cmp(a.message_id,b.message_id));report.body_sha256=digest(report.body_hashes);
  report.counts={agents:agents.length,threads:threads.length,messages:messages.length,structured:messages.filter(m=>m.summary!==null).length,legacy:messages.filter(m=>m.summary===null).length,
    replies:messages.filter(m=>m.in_reply_to).length,requests:requests.length,done:requests.filter(r=>r.state==="done").length,pending:requests.filter(r=>r.state==="pending").length,cursors:cursors.length};
  report.thread_counts=threads.map(t=>({thread_id:t.thread_id,message_count:t.message_count,last_seq:t.last_seq}));
  report.pending_requests=requests.filter(r=>r.state==="pending");
  return {agents,threads,messages:topo,requests,thread_cursors:cursors};
}
const sqlVal=v=>v===null?"NULL":typeof v==="number"&&Number.isSafeInteger(v)?String(v):typeof v==="string"&&!v.includes("\0")?"'"+v.replace(/'/g,"''")+"'":(()=>{throw Error("UNSUPPORTED_SQL_VALUE")})();
function sqlFor(table,rows) {
  const cols=TABLES[table].columns;
  return rows.map(row=>{const s="INSERT INTO "+table+"("+cols.join(",")+") VALUES ("+cols.map(c=>sqlVal(row[c])).join(",")+");";
    if(Buffer.byteLength(s)>90000)throw Error("SQL_STATEMENT_TOO_LARGE");return s;}).join("\n")+"\n";
}
function canonicalRows(table,rows) {
  const columns=TABLES[table].columns;
  return rows.map(r=>columns.map(c=>{if(!Object.hasOwn(r,c))throw Error("MISSING_READBACK_COLUMN");return r[c];}));
}
function queryRows(db,t){const {columns,order}=TABLES[t];return db.prepare("SELECT "+columns.join(",")+" FROM "+t+" ORDER BY "+order).all();}
function sortedPlan(t,rows) {
  const keys=TABLES[t].order.split(",");
  return [...rows].sort((a,b)=>{for(const k of keys){const n=cmp(a[k],b[k]);if(n)return n;}return 0;});
}
function validateSql(plan,schema,allSql,report) {
  const db=new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON;");db.exec(schema);db.exec("BEGIN;"+allSql+"COMMIT;");
    if(db.prepare("PRAGMA foreign_key_check").all().length)throw Error("FK_CHECK_FAILED");
    if(db.prepare("PRAGMA integrity_check").get().integrity_check!=="ok")throw Error("SQLITE_INTEGRITY_FAILED");
    const expected={tables:{},body_sha256:report.body_sha256};
    for(const t of Object.keys(TABLES)) {
      const planned=canonicalRows(t,sortedPlan(t,plan[t])),actual=canonicalRows(t,queryRows(db,t));
      if(digest(planned)!==digest(actual)||planned.length!==actual.length)throw Error("TABLE_ROUNDTRIP_MISMATCH:"+t);
      expected.tables[t]={count:actual.length,sha256:digest(actual)};
    }
    const bodies=queryRows(db,"messages");
    const byId=new Map(report.body_hashes.map(r=>[r.message_id,r.column_body_sha256]));
    if(bodies.some(m=>digest([m.summary,m.detail,m.legacy_body])!==byId.get(m.message_id)))throw Error("BODY_ROUNDTRIP_HASH_MISMATCH");
    db.exec("INSERT INTO messages_fts(messages_fts,rank) VALUES('integrity-check',1)");
    let searches=0;
    for(const m of bodies)for(const s of [m.summary,m.detail,m.legacy_body]){
      const token=s?.match(/[\p{L}\p{N}]{3}/u)?.[0];if(!token)continue;
      const row=db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? AND rowid=?").get('"'+token.replace(/"/g,'""')+'"',m.seq);
      if(!row)throw Error("FTS_SEARCH_MISMATCH");searches++;
    }
    report.validation={sqlite:db.prepare("SELECT sqlite_version() AS version").get().version,foreign_keys:"ok",integrity:"ok",body_roundtrip:"ok",fts_integrity:"ok",fts_field_searches:searches,table_hashes:"ok"};
    return expected;
  } finally {db.close();}
}
export function runPlan({snapshot,agentModes,decisions={},schemaPath=SCHEMA,out}) {
  mkdirSync(out,{recursive:false}); // Never overwrite a prior plan, or leave stale SQL beside blocked report.
  const report={version:1,dry_run:true,ready:false,blockers:[],warnings:[],fallback_dates:[],legacy_correlation_only:[],applied_decisions:[]};
  try {
    const plan=buildPlan(snapshot,agentModes,decisions,report);
    if(!report.blockers.length){
      const agentsSql=sqlFor("agents",plan.agents),historySql=["threads","messages","requests","thread_cursors"].map(t=>sqlFor(t,plan[t])).join("");
      const schema=readFileSync(schemaPath,"utf8");
      const expected=validateSql(plan,schema,agentsSql+historySql,report);
      writeFileSync(join(out,"expected.json"),JSON.stringify(expected,null,2));
      writeFileSync(join(out,"agents.sql"),agentsSql);writeFileSync(join(out,"history.sql"),historySql);
      writeFileSync(join(out,"import.sql"),agentsSql+historySql);
      report.schema_sha256=sha(schema);report.import_sha256=sha(agentsSql+historySql);
      report.ready=true;
    }
  } catch(e) { report.blockers.push({code:safeCode(e)}); }
  writeFileSync(join(out,"report.json"),JSON.stringify(report,null,2));
  return report;
}
export function verifyReadback(expectedDir,readbackDir,onlyAgents=false) {
  const expected=json(join(expectedDir,"expected.json"));const result={};
  for(const t of onlyAgents?["agents"]:Object.keys(TABLES)) {
    const res=json(join(readbackDir,t+".json"));
    if(!Array.isArray(res)||res.length!==1||res[0].success!==true||!Array.isArray(res[0].results))throw Error("INVALID_READBACK:"+t);
    const rows=canonicalRows(t,sortedPlan(t,res[0].results));
    const hash=digest(rows),count=rows.length;
    result[t]={count,sha256:hash,matched:count===expected.tables[t].count&&hash===expected.tables[t].sha256};
  }
  return {matched:Object.values(result).every(x=>x.matched),tables:result};
}
function cli() {
  const [action,...args]=process.argv.slice(2);const options={};
  if(args.length%2)throw Error("Expected flag/value pairs");
  for(let i=0;i<args.length;i+=2){if(!/^--[a-z-]+$/.test(args[i])||Object.hasOwn(options,args[i]))throw Error("Invalid flag");options[args[i]]=args[i+1];}
  if(action==="plan") {
    const allowed=["--snapshot","--agent-modes","--decisions","--schema","--out"];
    if(Object.keys(options).some(k=>!allowed.includes(k))||["--snapshot","--agent-modes","--out"].some(k=>!options[k]))throw Error("Usage: plan --snapshot DIR --agent-modes JSON --out NEW_DIR [--decisions JSON] [--schema SQL]");
    const r=runPlan({snapshot:options["--snapshot"],agentModes:json(options["--agent-modes"]),decisions:options["--decisions"]?json(options["--decisions"]):{},
      schemaPath:options["--schema"]??SCHEMA,out:options["--out"]});
    console.log(JSON.stringify({ready:r.ready,counts:r.counts??null,blocker_codes:r.blockers.map(x=>x.code),validation:r.validation??null}));if(!r.ready)process.exitCode=2;
  } else if(action==="verify"||action==="verify-agents") {
    if(Object.keys(options).some(k=>!["--expected","--readback"].includes(k))||!options["--expected"]||!options["--readback"])throw Error("Usage: verify --expected PLAN_DIR --readback JSON_DIR");
    const v=verifyReadback(options["--expected"],options["--readback"],action==="verify-agents");console.log(JSON.stringify(v));if(!v.matched)process.exitCode=2;
  } else throw Error("Use plan, verify-agents or verify");
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {try{cli();}catch(e){console.error("Migration stopped:",safeCode(e));process.exitCode=2;}}
