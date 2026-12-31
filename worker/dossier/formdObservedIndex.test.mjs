import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {parseObservedFormDIndexQuery,readObservedFormDIndex} from "../src/formdObservedIndex.js";
import {handleObservedFormDIndex} from "../src/search.js";
import worker from "../src/index.js";
const start="2026-12-31T18:15:05.000Z",finish="2026-12-31T18:15:18.000Z",now=new Date("2026-12-31T23:00:00Z");
const a="0000000001-26-000001",b="0000000002-26-000002",c="0000000003-26-000003";
const index={schema:"formd-window-membership@2",captured_utc:start,startdt:"2026-12-30",enddt:"2026-12-31",partial_index:true,coverage_basis:"observed_unique_accessions_not_full_window",upstream_total:2,unique_adsh:3,source_conflicting_accessions:[],
  source_days:[{day:"2026-12-30",source:"sec_daily_master",complete:true},{day:"2026-12-31",source:"sec_efts_partial",complete:false}],
  filings:[{adsh:a,cik:"1",cikCandidates:["1","2"],fd:"2026-12-31",ft:"D"},{adsh:b,cik:"3",cikCandidates:["3"],fd:"2026-12-30",ft:"D/A",disseminationDay:"2026-12-30"},{adsh:c,cik:"4",cikCandidates:["4"],fd:"2026-12-29",ft:"D",disseminationDay:"2026-12-30"}]};
const archive=[{accession_no:a,cik:"2",file_date:"2026-12-31",form_type:"D",source_sha256:"a".repeat(64),first_observed_utc:finish},{accession_no:c,cik:"4",file_date:"2026-12-30",form_type:"D",source_sha256:"b".repeat(64),first_observed_utc:finish}];
function fixture({source=index,rows=archive,override={},bodyOverride,failRead=false}={}){
 const bytes=Buffer.from(JSON.stringify(source)),hash=createHash("sha256").update(bytes).digest("hex"),run={run_id:"synthetic",started_at:start,finished_at:finish,records_fetched:source.filings.length,status:"ok",r2_key:`form-d-index/2026-12-31/${hash}.json`,payload_sha256:hash,...override};
 let calls=0;
 const env={DB:{prepare(sql){let vals=[];return {bind(...v){vals=v;return this},async first(){if(sql.includes("harvest_runs"))return run;if(sql.includes("search_rate_limits"))return {count:1};return null;},async run(){return {success:true}},async all(){calls++;if(failRead)throw Error("unavailable");return {success:true,results:rows.filter(r=>vals.includes(r.accession_no))}}}}},ARCHIVE:{async get(){const raw=bodyOverride??bytes;return {size:raw.length,arrayBuffer:async()=>raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.byteLength)}}}};
 return {env,hash,calls:()=>calls};
}
const query=(s="")=>parseObservedFormDIndexQuery(new URLSearchParams(s));
test("retained index states remain distinct; alternate CIK binds identity; late date conflict not rewritten",async()=>{
 const f=fixture(),r=await readObservedFormDIndex(f.env,query(),now);
 assert(r.ok,JSON.stringify(r));
 assert.equal(r.coverage.index_snapshot_sha256,f.hash);
 assert.equal(r.coverage.observed_candidates_total,3);
 assert.equal(r.coverage.full_window_index_coverage_established,false);
 assert.deepEqual(r.page_archive_states,{matched:1,index_only:1,conflicting:1});
 assert.equal(r.rows.find(x=>x.accession_no===a).archive_identity.cik,"2");
 assert.equal(r.rows.find(x=>x.accession_no===c).observation_scope,"late_disseminated_or_outside_window");
 assert(r.rows.every(x=>x.issuer_or_offering_terms_verified===false));
 assert.equal(r.rows.find(x=>x.accession_no===b).archive_identity,null);
 assert.match(r.coverage.notice,/not a verified retained XML body/);
});
test("exact CIK and accession scope; pagination only queries returned keys",async()=>{
 const f=fixture(),r=await readObservedFormDIndex(f.env,query("cik=0002&limit=1"),now);
 assert.equal(r.pagination.totalMatched,1);assert.equal(r.rows[0].accession_no,a);
 const m=await readObservedFormDIndex(f.env,query("accession_no="+b),now);
 assert.equal(m.rows[0].archive_state,"index_only");assert.equal(f.calls(),2);
 const empty=await readObservedFormDIndex(f.env,query("cik=999"),now);
 assert.equal(empty.pagination.totalMatched,0);assert.equal(f.calls(),2);
});
test("fail closed on stale receipt, digest substitution, invalid count/duplicate, unsuccessful archive lookup",async()=>{
 for(const f of [fixture({override:{status:"error"}}),fixture({override:{finished_at:"2026-12-30T18:00:00Z"}}),
  fixture({bodyOverride:Buffer.from(JSON.stringify({...index,partial_index:false}))}),fixture({source:{...index,upstream_total:99}}),
  fixture({source:{...index,filings:[index.filings[0],index.filings[0],index.filings[2]]}}),fixture({failRead:true})]){
  const r=await readObservedFormDIndex(f.env,query(),now);assert(!r.ok,JSON.stringify(r));assert.equal(r.coverage.status,"unavailable");
 }
});
test("reject abusive or unsupported index filters; never treat non-XML money/issuer filters as zero",()=>{
 for(const s of ["state=CA","q=Acme","min_offering_usd=100","cik=0","form_type=X","limit=101","offset=-1","limit=1&limit=2","from_date=2026-02-31","to_date=2026-12-01&from_date=2026-12-31"])assert.throws(()=>query(s),s);
});
test("source-conflicted candidates are excluded from index rows with explicit count",async()=>{
 const r=await readObservedFormDIndex(fixture({source:{...index,source_conflicting_accessions:[a]}}).env,query(),now);
 assert(r.ok);assert.equal(r.coverage.excluded_conflicting_candidates,1);assert(!r.rows.some(x=>x.accession_no===a));
});
test("HTTP and MCP advertise the separate observed-index path and reject unsupported filters",async()=>{
 const env=fixture().env;
 const bad=await handleObservedFormDIndex(new Request("https://signals.estcheck.com/api/form-d/observed-index?state=CA"),env,new URL("https://signals.estcheck.com/api/form-d/observed-index?state=CA"));
 assert.equal(bad.status,400);
 const resp=await worker.fetch(new Request("https://signals.estcheck.com/mcp",{method:"POST",body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list"})}),env);
 const data=await resp.json();assert(data.result.tools.some(t=>t.name==="query_form_d_index"&&t.annotations.readOnlyHint));
});
