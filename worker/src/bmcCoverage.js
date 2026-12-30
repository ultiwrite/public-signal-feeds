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
