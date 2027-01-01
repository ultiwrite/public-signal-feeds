// Preserve observed but unacquired accessions across rolling-window expiry.
// This is an acquisition queue, never a second current index or a clearance.
const LIMIT=2000, MAX_BYTES=2*1024*1024;
const digest=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v);
const adsh=v=>typeof v==="string"&&/^\d{10}-\d{2}-\d{6}$/.test(v);
const day=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,10)===v;
const cik=v=>typeof v==="string"&&/^[1-9]\d{0,9}$/.test(v);
function valid(f){
  return f&&adsh(f.adsh)&&day(f.fd)&&["D","D/A"].includes(f.ft)&&cik(f.cik)&&
    Array.isArray(f.cikCandidates)&&f.cikCandidates.length>0&&f.cikCandidates.length<=100&&
    f.cikCandidates.every(cik)&&f.cikCandidates.includes(f.cik);
}
export async function readFormDRecoveryParent(env,startdt,now){
  try {
    const run=await env.DB.prepare("SELECT started_at,finished_at,records_fetched,r2_key,payload_sha256 FROM harvest_runs WHERE source='sec_form_d_complete' AND status='ok' ORDER BY started_at DESC,run_id DESC LIMIT 1").first();
    if(!run)return {state:"no_prior_receipt",snapshot:null};
    const started=Date.parse(run.started_at),finished=Date.parse(run.finished_at),d=day(run.started_at?.slice(0,10))?run.started_at.slice(0,10):null;
    if(!d||!Number.isFinite(started)||!Number.isFinite(finished)||finished<started||finished>+now||!digest(run.payload_sha256)||
       run.r2_key!==`form-d-index/${d}/${run.payload_sha256}.json`)throw new Error("prior_receipt_invalid");
    const obj=await env.ARCHIVE.get(run.r2_key);
    if(!obj||!Number.isSafeInteger(obj.size)||obj.size<2||obj.size>MAX_BYTES)throw new Error("prior_body_unavailable");
    const bytes=await obj.arrayBuffer();
    if(bytes.byteLength!==obj.size||bytes.byteLength>MAX_BYTES)throw new Error("prior_body_size_mismatch");
    const sha=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
    if(sha!==run.payload_sha256)throw new Error("prior_digest_mismatch");
    const s=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    if(s.schema!=="formd-window-membership@2"||s.captured_utc!==run.started_at||!day(s.startdt)||s.startdt>startdt||s.enddt!==d||
       !Array.isArray(s.filings)||s.filings.length>5000||s.filings.length!==s.unique_adsh||s.filings.length!==run.records_fetched||
       !Array.isArray(s.source_conflicting_accessions)||s.source_conflicting_accessions.length>5000||s.source_conflicting_accessions.some(x=>!adsh(x))||
       (s.recovery_candidates!==undefined&&(!Array.isArray(s.recovery_candidates)||s.recovery_candidates.length>LIMIT)))throw new Error("prior_scope_invalid");
    if(s.filings.some(f=>!valid(f)||f.fd>s.enddt)||new Set(s.filings.map(f=>f.adsh)).size!==s.filings.length||
       (s.recovery_candidates||[]).some(f=>!valid(f)||!digest(f.index_receipt_sha256)||f.fd>=s.startdt)||new Set((s.recovery_candidates||[]).map(f=>f.adsh)).size!==(s.recovery_candidates||[]).length)throw new Error("prior_membership_invalid");
    return {state:"verified_prior_receipt",snapshot:s,sha};
  }catch{return {state:"prior_receipt_unavailable",snapshot:null};}
}
export function buildFormDRecoveryCandidates(parent,current,sourceConflicts,startdt){
  if(!parent.snapshot)return {candidates:[],conflicts:0};
  const seen=new Map(),blocked=new Set([...sourceConflicts,...parent.snapshot.source_conflicting_accessions]),fresh=new Set(current.map(x=>x.adsh));
  let conflictCount=0;
  for(const f of [...(parent.snapshot.recovery_candidates||[]),...parent.snapshot.filings]){
    if(f.fd>=startdt||fresh.has(f.adsh)||blocked.has(f.adsh))continue;
    const old=seen.get(f.adsh);
    if(old&&(old.fd!==f.fd||old.ft!==f.ft||!old.cikCandidates.some(c=>f.cikCandidates.includes(c)))){
      seen.delete(f.adsh);blocked.add(f.adsh);conflictCount++;continue;
    }
    if(!old)seen.set(f.adsh,{adsh:f.adsh,cik:f.cik,cikCandidates:f.cikCandidates,fd:f.fd,ft:f.ft,index_receipt_sha256:f.index_receipt_sha256||parent.sha});
  }
  return {candidates:[...seen.values()].sort((a,b)=>a.fd.localeCompare(b.fd)||a.adsh.localeCompare(b.adsh)),conflicts:conflictCount};
}
export function boundFormDRecovery(missing){
  return {candidates:missing.slice(0,LIMIT),overflow:Math.max(0,missing.length-LIMIT)};
}
