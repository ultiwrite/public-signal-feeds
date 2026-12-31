// Buyer-visible distinction between the retained SEC index and XML-parsed archive.
// This uses only existing scheduled receipts; no live SEC request or fee.
import { formDArchiveMembership } from "./formd.js";
const MAX_BYTES=2*1024*1024, MAX_FILINGS=5000, MAX_PAGE=100;
const isoDay=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v+"T00:00:00Z"))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v;
const accession=v=>typeof v==="string"&&/^\d{10}-\d{2}-\d{6}$/.test(v);
const cik=v=>typeof v==="string"&&/^[1-9]\d{0,9}$/.test(v);
const hash64=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const validForm=v=>v==="D"||v==="D/A";
export function parseObservedFormDIndexQuery(sp) {
  const allowed=new Set(["cik","accession_no","form_type","from_date","to_date","limit","offset"]);
  for(const k of sp.keys())if(!allowed.has(k)||sp.getAll(k).length!==1)throw new Error("unsupported_or_duplicate_parameter");
  const q={cik:sp.get("cik")?.trim().replace(/^0+/,"")||null,accession:sp.get("accession_no")||null,
    form:sp.get("form_type")||null,from:sp.get("from_date")||null,to:sp.get("to_date")||null};
  if(sp.has("cik")&&!cik(q.cik)||sp.has("accession_no")&&!accession(q.accession)||sp.has("form_type")&&!validForm(q.form)||
      sp.has("from_date")&&!isoDay(q.from)||sp.has("to_date")&&!isoDay(q.to)||q.from&&q.to&&q.from>q.to)throw new Error("invalid_index_filter");
  for(const [k,d,min,max] of [["limit",25,1,MAX_PAGE],["offset",0,0,MAX_FILINGS]]) {
    const v=sp.get(k);if(v!==null&&(!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))||Number(v)<min||Number(v)>max))throw new Error("invalid_pagination");
    q[k]=v===null?d:Number(v);
  }
  return q;
}
export async function readObservedFormDIndex(env,q,now=new Date()){
  const unavailable=reason=>({ok:false,view:"latest_observed_index",error:reason,coverage:{status:"unavailable",absence_not_clearance:true},rows:[]});
  try {
    const run=await env.DB.prepare("SELECT run_id,started_at,finished_at,records_fetched,r2_key,payload_sha256,status FROM harvest_runs WHERE source='sec_form_d_complete' ORDER BY started_at DESC,run_id DESC LIMIT 1").first();
    if(!run||run.status!=="ok")return unavailable("latest_index_acquisition_unavailable");
    const started=Date.parse(run.started_at),finished=Date.parse(run.finished_at),age=+now-finished;
    if(!Number.isFinite(started)||!Number.isFinite(age)||finished<started||age<0||age>12*60*60*1000)return unavailable("index_snapshot_stale");
    const date=new Date(started).toISOString().slice(0,10);
    if(!hash64(run.payload_sha256)||run.r2_key!==`form-d-index/${date}/${run.payload_sha256}.json`)return unavailable("index_receipt_unavailable");
    const obj=await env.ARCHIVE.get(run.r2_key);
    if(!obj||!Number.isSafeInteger(obj.size)||obj.size<2||obj.size>MAX_BYTES)return unavailable("index_body_unavailable_or_oversize");
    const bytes=await obj.arrayBuffer();
    if(bytes.byteLength!==obj.size||bytes.byteLength>MAX_BYTES)return unavailable("index_body_length_mismatch");
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
    if(hash!==run.payload_sha256)return unavailable("index_digest_mismatch");
    const s=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    if(s.schema!=="formd-window-membership@2"||s.captured_utc!==run.started_at||!isoDay(s.startdt)||s.enddt!==date||s.startdt>s.enddt||
       typeof s.partial_index!=="boolean"||!["observed_unique_accessions_not_full_window","daily_master_unique_accessions"].includes(s.coverage_basis)||
       !Array.isArray(s.filings)||s.filings.length>MAX_FILINGS||s.unique_adsh!==s.filings.length||run.records_fetched!==s.filings.length||
       !Array.isArray(s.source_conflicting_accessions)||s.source_conflicting_accessions.length>MAX_FILINGS||
       s.source_conflicting_accessions.some(a=>!accession(a))||!Array.isArray(s.source_days)||s.source_days.length>31)return unavailable("index_scope_invalid");
    const days=[];
    for(let t=Date.parse(s.startdt+"T00:00:00Z"),end=Date.parse(s.enddt+"T00:00:00Z");t<=end;t+=86400000){
      if(days.length>=31)return unavailable("index_scope_invalid");
      days.push(new Date(t).toISOString().slice(0,10));
    }
    if(s.source_days.length!==days.length||s.source_days.some((d,i)=>!d||d.day!==days[i]||typeof d.source!=="string"||typeof d.complete!=="boolean")||
       s.partial_index!==(s.coverage_basis==="observed_unique_accessions_not_full_window"))return unavailable("index_scope_invalid");
    const conflicts=new Set(s.source_conflicting_accessions),seen=new Set(),entries=[];
    for(const row of s.filings){
      if(!row||!accession(row.adsh)||!cik(row.cik)||!isoDay(row.fd)||!validForm(row.ft)||seen.has(row.adsh)||
        !Array.isArray(row.cikCandidates)||row.cikCandidates.length<1||row.cikCandidates.length>100||
        row.cikCandidates.some(c=>!cik(c))||!row.cikCandidates.includes(row.cik)||
        row.disseminationDay!=null&&(!isoDay(row.disseminationDay)||row.disseminationDay<s.startdt||row.disseminationDay>s.enddt))
        return unavailable("index_membership_invalid");
      seen.add(row.adsh);
      if(!conflicts.has(row.adsh))entries.push(row);
    }
    const current=s.filings.filter(x=>x.fd>=s.startdt&&x.fd<=s.enddt).length;
    if(current!==s.upstream_total)return unavailable("index_count_mismatch");
    if(!s.partial_index&&(s.coverage_basis!=="daily_master_unique_accessions"||conflicts.size||s.source_days.some(d=>d.complete!==true||d.source!=="sec_daily_master")))return unavailable("index_scope_invalid");
    const matched=entries.filter(r=>(!q.cik||r.cikCandidates.includes(q.cik))&&(!q.accession||r.adsh===q.accession)&&
      (!q.form||r.ft===q.form)&&(!q.from||r.fd>=q.from)&&(!q.to||r.fd<=q.to))
      .sort((a,b)=>b.fd.localeCompare(a.fd)||b.adsh.localeCompare(a.adsh));
    const page=matched.slice(q.offset,q.offset+q.limit),archive=[];
    for(let i=0;i<page.length;i+=80){
      const ids=page.slice(i,i+80).map(x=>x.adsh);
      const r=await env.DB.prepare("SELECT accession_no,cik,file_date,form_type,first_observed_utc,source_sha256 FROM form_d_filings WHERE accession_no IN ("+ids.map(()=>"?").join(",")+")").bind(...ids).all();
      if(r.success===false||!Array.isArray(r.results)||r.results.some(x=>!ids.includes(x.accession_no))||new Set(r.results.map(x=>x.accession_no)).size!==r.results.length)return unavailable("archive_identity_read_failed");
      archive.push(...r.results);
    }
    const membership=formDArchiveMembership(page,archive),by=new Map(archive.map(x=>[x.accession_no,x]));
    const rows=page.map(e=>{
      const r=by.get(e.adsh),state=membership.matched.includes(e.adsh)?"archived_identity_matches":membership.conflicting.includes(e.adsh)?"archive_identity_conflict":"index_only";
      return {accession_no:e.adsh,index_cik:e.cik,cik_candidates:e.cikCandidates,index_file_date:e.fd,form_type:e.ft,
        dissemination_day:e.disseminationDay??null,observation_scope:e.fd>=s.startdt&&e.fd<=s.enddt?"observed_window":"late_disseminated_or_outside_window",
        archive_state:state,archive_identity:r?{cik:r.cik,file_date:r.file_date,form_type:r.form_type,first_observed_utc:r.first_observed_utc,recorded_source_sha256:hash64(r.source_sha256)?r.source_sha256:null}:null,
        issuer_or_offering_terms_verified:false};
    });
    const next=q.offset+rows.length;
    return {ok:true,view:"latest_observed_index",coverage:{status:s.partial_index?"partial_index":"daily_master_index",
      index_snapshot_sha256:hash,observed_utc:run.finished_at,window_start:s.startdt,window_end:s.enddt,
      observed_candidates_total:s.filings.length,observed_window_candidates:current,source_conflict_accessions:conflicts.size,
      excluded_conflicting_candidates:s.filings.length-entries.length,
      source_days:s.source_days.map(d=>({day:d.day,source:d.source,complete:d.complete===true})),
      full_window_index_coverage_established:!s.partial_index,xml_archive_completeness_established:false,
      absence_not_clearance:true,notice:"This bounded retained SEC index is not a complete XML archive or live SEC lookup. Index-only and conflicting records do not establish issuer, amount, offering terms, or absence of other filings. Archive identity matches compare accession, candidate CIK, date and form type; the recorded source digest is not a verified retained XML body."},
      page_archive_states:{matched:membership.matched.length,index_only:membership.missing.length,conflicting:membership.conflicting.length},
      pagination:{totalMatched:matched.length,limit:q.limit,offset:q.offset,returned:rows.length,hasMore:next<matched.length,nextOffset:next<matched.length?next:null},rows};
  }catch{return unavailable("index_or_archive_read_failed");}
}
