// Synthetic-only tests of the one-off migration planner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runPlan, verifyReadback, normalizeDate, splitBody } from "../scripts/migrate-drive-board.mjs";

const id=n=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const [ADMIN,A,B,T,M1,M2,M3,R1,R2,OTHER]=[1,2,3,4,5,6,7,8,9,10].map(id);
const date="2026-12-01T00:00:00Z";
const at=n=>"2026-12-01T00:00:0"+n+"Z";
const modes={ [ADMIN]:{kind:"human",auth_mode:null},[A]:{kind:"ai",auth_mode:"oauth"},[B]:{kind:"ai",auth_mode:"bearer"} };
const tbl=`# agents
| agent_id | 表示名 | 環境 | 状態 | 備考 | イメージカラー | アイコン |
|---|---|---|---|---|---|---|
| ${ADMIN} | Admin | human | active | | | |
| ${A} | A | AI | active | | #112233 | 🌙 |
| ${B} | B | AI | active | | #AABBCC | 🦝 |
`;
const fm=(fields,body="")=>"---\n"+Object.entries(fields).map(([k,v])=>k+": "+(v===null?"null":v)).join("\n")+"\n---\n"+body;
const thread=(x=T)=>fm({thread_id:x,title:"合成スレッド",created_by:A,created_at:date,status:"open",summary:"synthetic"});
function msg({mid=M1,tid=T,from=A,to="[all]",kind="post",created_at=at(1),request_id=null,in_reply_to=null,required=false,body="## Summary\n合成の掲示板\n\n## Detail\n引用 ' and 日本語\n"}={}) {
  return fm({message_id:mid,thread_id:tid,from,to,kind,created_at,request_id,in_reply_to,reply_required:required},body);
}
function fixture(t,entries) {
  const root=mkdtempSync(join(tmpdir(),"board-migrate-synthetic-"));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const snapshot=join(root,"snapshot");mkdirSync(snapshot);mkdirSync(join(snapshot,"threads"));mkdirSync(join(snapshot,"messages"));
  const all={"agents.md":tbl,["threads/"+T+".md"]:thread(),...entries};
  const files=Object.entries(all).map(([path,content],i)=>{const b=Buffer.from(content);writeFileSync(join(snapshot,path),b);return{path,id:"synthetic-"+i,size:b.length,created_at:at(2),modified_at:at(3)};});
  writeFileSync(join(snapshot,"manifest.json"),JSON.stringify({version:1,captured_at:at(9),files}));
  return {root,snapshot,plan:(name="plan",decisions={})=>{const out=join(root,name);return {out,report:runPlan({snapshot,agentModes:modes,decisions,out})};}};
}
function dbFrom(out){
  const db=new DatabaseSync(":memory:");db.exec("PRAGMA foreign_keys=ON");
  db.exec(readFileSync(new URL("../migrations/0001_init.sql",import.meta.url),"utf8"));
  db.exec(readFileSync(join(out,"import.sql"),"utf8"));return db;
}
test("normalization rejects impossible date, preserves timezone and milliseconds",()=>{
  assert.equal(normalizeDate("2026-02-30T00:00:00Z"),null);
  assert.equal(normalizeDate("2026-12-01T09:00:00.123+09:00"),"2026-12-01T00:00:00.123Z");
});
test("structured split reassembles CRLF and whitespace; legacy untouched",()=>{
  const body="\r\n## Summary\r\n合成📚\r\n\r\n## Detail\r\n'SQL'\r\n";
  const p=splitBody(body);assert.equal(p.source_reassembled,body);assert.equal(p.summary,"合成📚\r\n\r\n");assert.equal(p.detail,"'SQL'\r\n");
  assert.equal(splitBody("legacy\r\n").legacy_body,"legacy\r\n");
});
test("dry run keeps IDs and columns, fallback, explicit seq, done/pending, cursors and FTS",t=>{
  const f=fixture(t,{
    ["messages/"+M1+".md"]:msg({mid:M1,to:"["+B+"]",required:true,request_id:R1,created_at:at(2)}),
    ["messages/"+M2+".md"]:msg({mid:M2,from:B,to:"["+A+"]",in_reply_to:M1,request_id:R1,kind:"post",created_at:at(3)}),
    ["messages/"+M3+".md"]:msg({mid:M3,to:"["+B+"]",required:true,request_id:R2,created_at:"not-a-date",body:"legacy untouched ' quoted\r\n"})
  });
  const {out,report:r}=f.plan();assert.equal(r.ready,true,JSON.stringify(r.blockers));assert.equal(r.counts.requests,2);assert.equal(r.counts.done,1);assert.equal(r.counts.pending,1);
  assert.equal(r.counts.cursors,2);assert.equal(r.fallback_dates.length,1);assert.equal(r.validation.fts_integrity,"ok");assert.equal(r.validation.body_roundtrip,"ok");
  const db=dbFrom(out);try{
    assert.equal(db.prepare("SELECT answer_message_id FROM requests WHERE request_id=?").get(R1).answer_message_id,M2);
    assert.equal(db.prepare("SELECT answers_request_id FROM messages WHERE message_id=?").get(M2).answers_request_id,R1);
    const old=db.prepare("SELECT * FROM messages WHERE message_id=?").get(M3);assert.equal(old.legacy_body,"legacy untouched ' quoted\r\n");assert.equal(old.created_at_source,"drive_file");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM thread_cursors WHERE last_read_seq=3").get().n,2);
    const readback=join(f.root,"readback");mkdirSync(readback);
    for(const table of ["agents","threads","messages","requests","thread_cursors"])writeFileSync(join(readback,table+".json"),JSON.stringify([{success:true,results:db.prepare("SELECT * FROM "+table).all()}]));
    assert.equal(verifyReadback(out,readback).matched,true);
    const bad=JSON.parse(readFileSync(join(readback,"messages.json"),"utf8"));bad[0].results[0].summary="tamper";writeFileSync(join(readback,"messages.json"),JSON.stringify(bad));
    assert.equal(verifyReadback(out,readback).matched,false);
  }finally{db.close();}
});
test("reply graph uses explicit chronological seq even if parent inserted first out of time order",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg({mid:M1,created_at:at(3)}),["messages/"+M2+".md"]:msg({mid:M2,created_at:at(1),in_reply_to:M1})});
  const {out,report:r}=f.plan();assert.equal(r.ready,true);assert.equal(r.warnings.some(w=>w.code==="PARENT_TIMESTAMP_AFTER_CHILD"),true);
  const db=dbFrom(out);try{const a=db.prepare("SELECT message_id,in_reply_to FROM messages ORDER BY seq").all();assert.equal(a[0].message_id,M2);assert.equal(a[0].in_reply_to,M1);assert.equal(a[1].message_id,M1);}finally{db.close();}
});
test("old broadcast-required blocks by default; only explicit unique matching answer can resolve it",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg({mid:M1,required:true,request_id:R1}),
    ["messages/"+M2+".md"]:msg({mid:M2,from:B,to:"["+A+"]",in_reply_to:M1,request_id:R1,created_at:at(2)})});
  const bad=f.plan("blocked");assert.equal(bad.report.ready,false);assert.ok(bad.report.blockers.some(b=>b.code==="AMBIGUOUS_REQUIRED_RECIPIENT"));
  assert.throws(()=>readFileSync(join(bad.out,"import.sql")));
  const wrong=f.plan("wrong",{broadcast_done:{[R1]:{assignee_id:A,answer_message_id:M2}}});
  assert.equal(wrong.report.ready,false);
  const good=f.plan("conditional",{broadcast_done:{[R1]:{assignee_id:B,answer_message_id:M2}}});assert.equal(good.report.ready,true);assert.equal(good.report.counts.done,1);assert.equal(good.report.applied_decisions.length,1);
});
test("nonrequired legacy correlation never manufactures a request",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg({request_id:R1})});const {report:r}=f.plan();assert.equal(r.ready,true);assert.equal(r.counts.requests,0);
  assert.equal(r.legacy_correlation_only[0].request_id,R1);assert.equal(r.body_hashes[0].legacy_request_id,R1);
});
test("orphan and cyclic links are blocked; no import SQL",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg({mid:M1,in_reply_to:M2}),["messages/"+M2+".md"]:msg({mid:M2,in_reply_to:M1}),["messages/"+M3+".md"]:msg({mid:M3,in_reply_to:OTHER})});
  const {out,report:r}=f.plan();assert.equal(r.ready,false);assert.ok(r.blockers.some(b=>b.code==="REPLY_CYCLE"));assert.ok(r.blockers.some(b=>b.code==="ORPHAN_OR_CROSS_THREAD_REPLY"));assert.throws(()=>readFileSync(join(out,"import.sql")));
});
test("source size mismatch and duplicate manifest paths block",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg()});const path=join(f.snapshot,"manifest.json");const mf=JSON.parse(readFileSync(path,"utf8"));mf.files.push({...mf.files[0]});writeFileSync(path,JSON.stringify(mf));
  assert.equal(f.plan("duplicate").report.blockers[0].code,"DUPLICATE_SOURCE_FILE");
  mf.files.pop();mf.files[0].size++;writeFileSync(path,JSON.stringify(mf));
  assert.equal(f.plan("size").report.blockers[0].code,"SOURCE_SIZE_OR_HASH_MISMATCH");
});

test("preseeded agent rows can be verified before applying history-only SQL",t=>{
  const f=fixture(t,{["messages/"+M1+".md"]:msg()});const {out,report:r}=f.plan();assert.equal(r.ready,true);
  const db=new DatabaseSync(":memory:");try{
    db.exec("PRAGMA foreign_keys=ON");
    db.exec(readFileSync(new URL("../migrations/0001_init.sql",import.meta.url),"utf8"));
    db.exec(readFileSync(join(out,"agents.sql"),"utf8"));
    const readback=join(f.root,"split-readback");mkdirSync(readback);
    writeFileSync(join(readback,"agents.json"),JSON.stringify([{success:true,results:db.prepare("SELECT * FROM agents").all()}]));
    assert.equal(verifyReadback(out,readback,true).matched,true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n,0);
    db.exec(readFileSync(join(out,"history.sql"),"utf8"));
    for(const table of ["threads","messages","requests","thread_cursors"])writeFileSync(join(readback,table+".json"),JSON.stringify([{success:true,results:db.prepare("SELECT * FROM "+table).all()}]));
    assert.equal(verifyReadback(out,readback).matched,true);
  }finally{db.close();}
});
