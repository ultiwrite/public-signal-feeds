import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker from "../src/index.js";
import { readLatestBmcSnapshot, bmcSourceProjection } from "../src/bmcCoverage.js";

const date=(n)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
const today=date(0), future=date(9), past=date(-2);
const rawDate=future.replaceAll("-","");
const observed=new Date(Date.now()-1000).toISOString();
const source=(dot,policy,ins="Carrier Insurance")=>({usdot_number:dot,policy_no:policy,cancl_effective_date:rawDate,docket_number:"MC1",ins_form_code:"91X",ins_type_desc:"BIPD",insurance_company_name:ins,max_cov_amount:"750000",effective_date:"20260101"});
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec(`CREATE TABLE harvest_runs(run_id TEXT PRIMARY KEY,started_at TEXT,finished_at TEXT,source TEXT,records_fetched INTEGER,records_upserted INTEGER,r2_key TEXT,payload_sha256 TEXT,status TEXT,error TEXT);
 CREATE TABLE motus_pending_cancellations(cancel_key TEXT PRIMARY KEY,usdot_number TEXT,docket_number TEXT,legal_name TEXT,phy_city TEXT,phy_state TEXT,phy_zip TEXT,power_units INTEGER,add_date TEXT,hm_ind TEXT,ins_form_code TEXT,ins_type_desc TEXT,policy_no TEXT,insurance_company_name TEXT,max_cov_amount REAL,effective_date TEXT,cancl_effective_date TEXT,first_observed_utc TEXT,last_seen_utc TEXT,source_sha256 TEXT,r2_key TEXT);
 CREATE TABLE search_rate_limits(bucket_key TEXT PRIMARY KEY,count INTEGER,expires_at INTEGER);`);
 const a=source("111","A"), collision=source("222","B"), changed=source("333","C"), missing=source("444","D"), b=source("555","E");
 const rows=[a,{...a},collision,{...collision,insurance_company_name:"Conflicting Insurer"},changed,missing,b];
 const doc={schema:"bmc35-source-snapshot@1",scope_date:today,offset:0,count_before:rows.length,count_after:rows.length,snapshot_coherent:true,source_rows_returned:rows.length,rows};
 let bytes=Buffer.from(JSON.stringify(doc)),sha=createHash("sha256").update(bytes).digest("hex"),key=`bmc35-pending/${today}/${sha}.json`;
 const insert=(raw,dt,state="TX",ins=raw.insurance_company_name)=>{
  const p=bmcSourceProjection(raw);
  db.prepare("INSERT INTO motus_pending_cancellations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
   raw.usdot_number+":"+raw.policy_no+":"+dt.replaceAll("-",""),raw.usdot_number,p.docket_number,"Fixture "+raw.usdot_number,"City",state,"00000",12,null,null,
   p.ins_form_code,p.ins_type_desc,raw.policy_no,ins,p.max_cov_amount,p.effective_date,dt,observed,observed,"prior","prior");
 };
 insert(a,future);insert(b,future,"CA");insert(collision,future);insert(changed,future,"TX","Old Insurer");
 insert(source("666","F"),future);insert(source("777","G"),past);
 db.prepare("INSERT INTO harvest_runs VALUES (?,?,?,?,?,?,?,?,?,NULL)").run("run",observed,observed,"fmcsa_bmc35_pending",rows.length,5,key,sha,"ok");
 const env={DB:{prepare(sql){let stmt=db.prepare(sql);function bound(args){return {all:async()=>({results:stmt.all(...args)}),first:async()=>stmt.get(...args)||null,run:async()=>({meta:{changes:stmt.run(...args).changes}})}}return {...bound([]),bind:(...a)=>bound(a)}}},
 ARCHIVE:{get:async k=>k===key?{size:bytes.length,arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)}:null}};
 return {db,env,sha,setBytes:(v)=>{bytes=v}};
}
const get=(env,path)=>worker.fetch(new Request("https://signals.estcheck.com"+path),env);

test("latest receipt membership excludes past, stale future, collision, missing and changed projection",async()=>{
 const {db,env,sha}=fixture();try{
  const s=await readLatestBmcSnapshot(env);assert.equal(s.ok,true);
  assert.deepEqual(s.rows.map(x=>x.usdot_number),["111","555"]);
  assert.equal(s.coverage.eligible_unique_keys,4);assert.equal(s.coverage.matched_archive_keys,3);
  assert.equal(s.coverage.matched_source_projection_rows,2);
  assert.equal(s.coverage.conflicting_keys,1);assert.equal(s.coverage.exact_duplicate_rows,1);
  assert.equal(s.coverage.missing_eligible_keys,1);assert.equal(s.coverage.unmatched_source_projections,1);
  assert.equal(s.coverage.full_source_coverage_established,false);
  assert.equal(s.coverage.source_snapshot_sha256,sha);
  assert.equal(s.rows[0].source_membership,"observed_in_latest_snapshot");
  const r=await get(env,"/api/bmc35/search?view=latest_snapshot&state=TX&limit=1");
  assert.equal(r.status,200);const j=await r.json();assert.equal(j.rows[0].usdot_number,"111");assert.equal(j.pagination.totalMatched,1);
  assert.equal(j.coverage.absentDoesNotEstablishClear,true);
  const all=await(await get(env,"/api/bmc35/search?view=latest_snapshot&limit=1&offset=1")).json();
  assert.equal(all.rows[0].usdot_number,"555");assert.equal(all.pagination.totalMatched,2);
 }finally{db.close()}
});
test("failed, stale or changed receipt is unavailable rather than zero current records",async()=>{
 const {db,env,setBytes}=fixture();try{
  setBytes(Buffer.from("{}"));let r=await get(env,"/api/bmc35/search?view=latest_snapshot");assert.equal(r.status,503);
  let j=await r.json();assert.equal(j.coverage.reason,"snapshot_digest_mismatch");
  db.prepare("UPDATE harvest_runs SET status='error'").run();
  r=await get(env,"/api/bmc35/search?view=latest_snapshot");assert.equal(r.status,503);j=await r.json();assert.equal(j.coverage.reason,"latest_acquisition_unavailable");assert.equal(j.coverage.absentDoesNotEstablishClear,true);
  db.prepare("UPDATE harvest_runs SET status='ok',finished_at='2000-01-01T00:00:00Z'").run();
  assert.equal((await readLatestBmcSnapshot(env)).reason,"source_snapshot_stale");
 }finally{db.close()}
});
test("MCP actual route does not offer a stale historical notice as current",async()=>{
 const {db,env}=fixture();try{
  const call=()=>worker.fetch(new Request("https://signals.estcheck.com/mcp",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"query_pending_cancellations",arguments:{limit:10}}})}),env);
  let j=await(await call()).json();let p=JSON.parse(j.result.content[0].text);
  assert.equal(p.ok,true);assert.deepEqual(p.rows.map(r=>r.usdot_number),["111","555"]);
  assert.equal(p.rows.some(r=>Object.hasOwn(r,"policy_no")||Object.hasOwn(r,"cancel_key")),false);
  assert.match(p.commercial_continuation.recommended_offer.deliverable,/historical/);
  db.prepare("UPDATE harvest_runs SET status='error'").run();
  j=await(await call()).json();p=JSON.parse(j.result.content[0].text);
  assert.equal(p.ok,false);assert.equal(p.error,"current_snapshot_unavailable");assert.equal(p.commercial_continuation,undefined);
 }finally{db.close()}
});
