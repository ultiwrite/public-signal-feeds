// A bounded, current FMCSA pending-cancellation snapshot is a better selection
// authority than a daily-reset positional cursor. The archive may contain
// historical/stale keys, so only actual current-source membership is coverage.
export const BMC_SNAPSHOT_LIMIT = 5000;
export const BMC_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const BMC_DB_KEY_LIMIT = 10000;

export function authoritativeCount(value) {
  if (!Array.isArray(value) || value.length !== 1 ||
      !/^(0|[1-9]\d*)$/.test(String(value[0]?.count ?? ""))) throw new Error("Malformed authoritative BMC-35 count");
  const count = Number(value[0].count);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid authoritative BMC-35 count");
  return count;
}
function validDate(v) {
  if (typeof v !== "string" || !/^\d{8}$/.test(v)) return false;
  const iso = v.slice(0,4)+"-"+v.slice(4,6)+"-"+v.slice(6,8);
  const d = new Date(iso+"T00:00:00Z");
  return Number.isFinite(+d) && d.toISOString().slice(0,10)===iso;
}
// Preserve the existing database key format. Distinct source rows can share it;
// those collisions must stay present in the raw evidence, not silently chosen.
export function bmcArchiveKey(row, todayC) {
  if (!row || typeof row !== "object") return null;
  const dot = String(row.usdot_number ?? "").trim();
  const policy = row.policy_no;
  const date = row.cancl_effective_date;
  if (!/^\d+$/.test(dot) || typeof policy !== "string" || !policy.trim() ||
      !validDate(date) || date < todayC) return null;
  return dot + ":" + policy + ":" + date;
}
function canonicalJson(v) {
  if(v===null || typeof v!=="object") return JSON.stringify(v);
  if(Array.isArray(v)) return "["+v.map(canonicalJson).join(",")+"]";
  return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonicalJson(v[k])).join(",")+"}";
}
export function bmcSnapshotOffset(count, cursor) {
  if (count <= BMC_SNAPSHOT_LIMIT) return 0;
  const n=Number(cursor?.cursor_offset??0);
  return String(cursor?.notes??"").startsWith("mode=bounded_partition") &&
    Number.isSafeInteger(n)&&n>=0&&n<count?n:0;
}
const FIELDS=["docket_number","ins_form_code","ins_type_desc","insurance_company_name","max_cov_amount","effective_date"];
export function bmcSourceProjection(row){
  const rawDate=String(row.effective_date??"").replace(/[^0-9]/g,"");
  const effective=rawDate.length===8?rawDate.slice(0,4)+"-"+rawDate.slice(4,6)+"-"+rawDate.slice(6,8):String(row.effective_date??"");
  return {docket_number:row.docket_number||null,ins_form_code:row.ins_form_code||null,ins_type_desc:row.ins_type_desc||null,
    insurance_company_name:row.insurance_company_name||null,
    max_cov_amount:row.max_cov_amount!=null&&Number.isFinite(Number(row.max_cov_amount))?Number(row.max_cov_amount):null,
    effective_date:row.effective_date?effective:null};
}
function projectionState(entry, archived){
  if(!archived||FIELDS.some(f=>!Object.hasOwn(archived,f)))return "unknown";
  const expected=bmcSourceProjection(entry.row);
  return FIELDS.every(f=>expected[f]===archived[f])?"matched":"changed";
}
export function buildBmcSnapshotPlan({ rows, before, after, offset, knownRows, todayC, batchLimit }) {
  if (!Array.isArray(rows) || rows.length > BMC_SNAPSHOT_LIMIT+1) throw new Error("Invalid bounded BMC-35 source snapshot");
  if (!validDate(todayC) || !Number.isSafeInteger(before)||before<0||
      !Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(batchLimit)||batchLimit<1) throw new Error("Invalid BMC-35 snapshot bounds");
  if(!Array.isArray(knownRows)||knownRows.length>BMC_DB_KEY_LIMIT+1) throw new Error("Invalid archive-key read");
  const fetchedRows=rows.slice(0,BMC_SNAPSHOT_LIMIT);
  const groups=new Map();
  let invalidRows=0;
  for(const row of fetchedRows){
    const key=bmcArchiveKey(row,todayC);
    if(!key){invalidRows++;continue}
    const signature=canonicalJson(row);
    const g=groups.get(key)??new Map();
    if(!g.has(signature))g.set(signature,{row,count:0});
    g.get(signature).count++;
    groups.set(key,g);
  }
  const unique=[];const collisionKeys=[];let exactDuplicateRows=0;let collisionRows=0;
  for(const [key,g] of groups){
    const entries=[...g.values()];
    exactDuplicateRows+=entries.reduce((s,e)=>s+e.count-1,0);
    if(g.size!==1){collisionKeys.push(key);collisionRows+=entries.length;continue}
    unique.push({key,row:entries[0].row});
  }
  const known=new Map(knownRows.slice(0,BMC_DB_KEY_LIMIT).map(x=>[x.cancel_key,x]));
  const missing=unique.filter(x=>!known.has(x.key));
  const changed=unique.filter(x=>known.has(x.key)&&projectionState(x,known.get(x.key))==="changed");
  const changedKeys=new Set(changed.map(x=>x.key));
  const refresh=unique.filter(x=>known.has(x.key)&&!changedKeys.has(x.key)).sort((a,b)=>String(known.get(a.key).last_seen_utc??"").localeCompare(String(known.get(b.key).last_seen_utc??""))||a.key.localeCompare(b.key));
  const selected=[...missing,...changed,...refresh].slice(0,Math.min(batchLimit,300));
  const coherent=offset===0&&before===after&&rows.length===before&&before<=BMC_SNAPSHOT_LIMIT;
  return {selected,eligibleKeys:unique.map(x=>x.key),eligibleEntries:unique,rows:fetchedRows,rawFetched:fetchedRows.length,returnedRows:rows.length,
    coherent,before,after,offset,invalidRows,exactDuplicateRows,collisionKeys,collisionRows,
    archiveMembershipReadComplete:knownRows.length<=BMC_DB_KEY_LIMIT,
    missingBefore:missing.length,changedBefore:changed.length};
}
export function measureBmcSnapshot(plan, postRows) {
  if(!Array.isArray(postRows)||postRows.length>BMC_DB_KEY_LIMIT+1)throw new Error("Invalid post-ingestion BMC-35 key read");
  const postMap=new Map(postRows.slice(0,BMC_DB_KEY_LIMIT).map(x=>[x.cancel_key,x]));
  const matching=plan.eligibleKeys.filter(k=>postMap.has(k)).length;
  const changedRemaining=plan.eligibleEntries.filter(entry=>postMap.has(entry.key)&&projectionState(entry,postMap.get(entry.key))==="changed").length;
  const projectionUnknown=plan.eligibleEntries.filter(entry=>postMap.has(entry.key)&&projectionState(entry,postMap.get(entry.key))==="unknown").length;
  const missing=plan.eligibleKeys.length-matching;
  const rawTotal=Math.max(plan.before,plan.after??0,plan.returnedRows+plan.offset);
  const membershipComplete=plan.archiveMembershipReadComplete&&postRows.length<=BMC_DB_KEY_LIMIT;
  const comp=plan.coherent&&membershipComplete&&plan.invalidRows===0&&plan.collisionKeys.length===0&&plan.exactDuplicateRows===0&&missing===0&&changedRemaining===0&&projectionUnknown===0;
  // The denominator is a raw upstream count; normalized distinct eligible keys
  // are a lower bound on represented rows, not proof of field freshness.
  const mode=plan.before>BMC_SNAPSHOT_LIMIT||plan.offset>0?"bounded_partition":"current_key_snapshot";
  const end=plan.offset+plan.rawFetched;
  const nextOffset=mode==="bounded_partition"&&missing===0&&changedRemaining===0&&end<rawTotal?end:mode==="bounded_partition"&&(missing>0||changedRemaining>0)?plan.offset:0;
  const status=comp?"complete":missing>0||changedRemaining>0?"draining":"partial";
  const notes=[`mode=${mode}`,`coverage_basis=current_eligible_key_presence_vs_raw_source_count`,
    `count_before=${plan.before}`,`count_after=${plan.after??"unavailable"}`,`snapshot_rows=${plan.rawFetched}`,`eligible_keys=${plan.eligibleKeys.length}`,
    `matched_keys=${matching}`,`missing_eligible_keys=${missing}`,`changed_projection_remaining=${changedRemaining}`,`projection_unknown=${projectionUnknown}`,`conflicting_keys=${plan.collisionKeys.length}`,
    `exact_duplicate_rows=${plan.exactDuplicateRows}`,`invalid_rows=${plan.invalidRows}`,`source_snapshot_coherent=${plan.coherent}`,
    `archive_key_read_complete=${membershipComplete}`,`offset=${plan.offset}`,`next_offset=${nextOffset}`].join(", ");
  return {matching,missing,rawTotal,comp,status,notes,nextOffset,membershipComplete,changedRemaining,projectionUnknown};
}

/** Latest coherent archived FMCSA membership, not live insurance verification.
 * Full source receipt is already acquired by the existing scheduled collector.
 * A raw archive row or a future effective date alone never identifies membership.
 */
export async function readLatestBmcSnapshot(env, now = new Date()) {
  const unavailable = reason => ({ ok:false, reason, scope:"latest_observed_snapshot", rows:[], coverage:null });
  try {
    const run=await env.DB.prepare("SELECT run_id,started_at,finished_at,records_fetched,r2_key,payload_sha256,status FROM harvest_runs WHERE source='fmcsa_bmc35_pending' ORDER BY started_at DESC,run_id DESC LIMIT 1").first();
    if(!run||run.status!=="ok")return unavailable("latest_acquisition_unavailable");
    const today=now.toISOString().slice(0,10), age=+now-Date.parse(run.finished_at);
    if(!Number.isFinite(age)||age<0||age>12*60*60*1000)return unavailable("source_snapshot_stale");
    if(!/^[a-f0-9]{64}$/.test(run.payload_sha256||"")||
       run.r2_key!==`bmc35-pending/${today}/${run.payload_sha256}.json`)return unavailable("current_day_snapshot_unavailable");
    const object=await env.ARCHIVE.get(run.r2_key);
    if(!object||!Number.isSafeInteger(object.size)||object.size<2||object.size>BMC_MAX_RESPONSE_BYTES)return unavailable("snapshot_body_unavailable_or_oversize");
    const bytes=await object.arrayBuffer();
    if(bytes.byteLength!==object.size||bytes.byteLength>BMC_MAX_RESPONSE_BYTES)return unavailable("snapshot_body_length_mismatch");
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
    if(hash!==run.payload_sha256)return unavailable("snapshot_digest_mismatch");
    const s=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
    if(s.schema!=="bmc35-source-snapshot@1"||s.scope_date!==today||s.snapshot_coherent!==true||s.offset!==0||
       !Array.isArray(s.rows)||s.source_rows_returned!==s.rows.length||run.records_fetched!==s.rows.length)return unavailable("snapshot_scope_incoherent");
    const plan=buildBmcSnapshotPlan({rows:s.rows,before:s.count_before,after:s.count_after,offset:s.offset,todayC:today.replaceAll("-",""),knownRows:[],batchLimit:1});
    if(!plan.coherent)return unavailable("snapshot_scope_incoherent");
    const ar=await env.DB.prepare("SELECT cancel_key,usdot_number,docket_number,legal_name,phy_city,phy_state,phy_zip,power_units,add_date,hm_ind,ins_form_code,ins_type_desc,policy_no,insurance_company_name,max_cov_amount,effective_date,cancl_effective_date,first_observed_utc,last_seen_utc,source_sha256,r2_key FROM motus_pending_cancellations WHERE cancl_effective_date >= ? ORDER BY cancel_key LIMIT ?").bind(today,BMC_DB_KEY_LIMIT+1).all();
    if(!Array.isArray(ar.results)||ar.results.length>BMC_DB_KEY_LIMIT)return unavailable("archive_membership_read_incomplete");
    const byKey=new Map(ar.results.map(r=>[r.cancel_key,r])), rows=[];
    let missing=0,unmatched=0;
    for(const entry of plan.eligibleEntries){
      const r=byKey.get(entry.key);
      if(!r){missing++;continue}
      const source=entry.row, expectedKey=bmcArchiveKey({usdot_number:r.usdot_number,policy_no:r.policy_no,cancl_effective_date:String(r.cancl_effective_date||"").replaceAll("-","")},today.replaceAll("-",""));
      if(expectedKey!==entry.key||projectionState(entry,r)!=="matched"){unmatched++;continue}
      rows.push({...r,source_snapshot_observed_utc:run.finished_at,source_snapshot_sha256:hash,source_membership:"observed_in_latest_snapshot"});
    }
    rows.sort((a,b)=>a.cancl_effective_date.localeCompare(b.cancl_effective_date)||
      Number(b.power_units??0)-Number(a.power_units??0)||a.cancel_key.localeCompare(b.cancel_key));
    const coverage={status:missing===0&&unmatched===0&&plan.collisionKeys.length===0&&plan.exactDuplicateRows===0&&plan.invalidRows===0?"matched_observed_snapshot":"partial_observed_snapshot",scope:"latest_observed_snapshot",source_snapshot_date:today,source_snapshot_observed_utc:run.finished_at,
      source_snapshot_sha256:hash,raw_source_rows:s.rows.length,eligible_unique_keys:plan.eligibleEntries.length,
      matched_archive_keys:plan.eligibleEntries.length-missing,matched_source_projection_rows:rows.length,
      missing_eligible_keys:missing,unmatched_source_projections:unmatched,conflicting_keys:plan.collisionKeys.length,
      exact_duplicate_rows:plan.exactDuplicateRows,invalid_rows:plan.invalidRows,source_snapshot_coherent:true,
      full_source_coverage_established:missing===0&&unmatched===0&&plan.collisionKeys.length===0&&plan.exactDuplicateRows===0&&plan.invalidRows===0,
      absent_does_not_establish_clear:true,absentDoesNotEstablishClear:true,
      notice:"These are unambiguous notices observed in the latest archived source snapshot and matched to stored source fields, not live insurance status. Conflicting or missing projections are excluded. Carrier census/enrichment comes from prior archive observations and may be stale. An absent notice does not establish insurance, clearance, replacement, rescission or active authority."};
    return {ok:true,scope:"latest_observed_snapshot",rows,coverage};
  } catch { return unavailable("snapshot_or_archive_read_failed"); }
}

export function filterLatestBmcRows(rows,{q="",usdot=null,state="",insurer="",fromDate=null,toDate=null,minPowerUnits=null}={}){
  const lower=v=>String(v??"").toLowerCase();
  const needle=lower(q), dotNeedle=String(q).replace(/[^0-9]/g,"")||q;
  return rows.filter(r=>
    (!q||[r.legal_name,r.docket_number,r.insurance_company_name,r.phy_city].some(v=>lower(v).includes(needle))||String(r.usdot_number)===dotNeedle)&&
    (!usdot||Number(r.usdot_number)===Number(usdot))&&(!state||String(r.phy_state??"").toUpperCase()===state)&&
    (!insurer||lower(r.insurance_company_name).includes(lower(insurer)))&&(!fromDate||r.cancl_effective_date>=fromDate)&&
    (!toDate||r.cancl_effective_date<=toDate)&&(minPowerUnits===null||Number(r.power_units??0)>=minPowerUnits));
}
