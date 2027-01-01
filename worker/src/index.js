// DWS Public Signals v2.3 — Complete Longitudinal Event Engine, Indexed Historical Search API, Overhauled MCP Apps UI, Telemetry, Stripe Fulfillment & Control Plane
import {
  SEARCH_SCHEMA_VERSION,
  handleAwardsSearch,
  handleBmc35Search,
  handleFormDSearch,
  handleObservedFormDIndex,
  handleMotusSearch,
} from "./search.js";
import {
  FORM_D_ROLLING_WINDOW_DAYS,
  SEC_POLITE_DELAY_MS,
  defaultSleep,
  fetchSecFormDWindow,
  readBoundedSecText,
  validateFormDXml,
  formDArchiveMembership,
  selectFormDWindowAttempt,
  projectFormDCursor,
  fetchWithSecRetry,
} from "./formd.js";
import {
  CUSTOM_BACKFILL_SKU,
  formatScopeSummary,
  fulfillCustomBackfillResponse,
  parseCustomBackfillScope,
} from "./backfillScope.js";
import {
  buildCommercialContinuation,
  buildUltiwriteEscalationHint,
  buildUsdotCommercialOptions,
  classifySignalsTrafficWithTool,
  generateContinuationId,
  isValidFunnelStage,
  resolveTrackedContinueRedirect,
  sanitizeContinuationId,
  summarizeCommercialFunnel,
  summarizeTelemetryRows,
} from "./telemetryConversion.js";
import { BMC_SNAPSHOT_LIMIT, BMC_MAX_RESPONSE_BYTES, BMC_DB_KEY_LIMIT, authoritativeCount,
  bmcSnapshotOffset, bmcArchiveKey, buildBmcSnapshotPlan, measureBmcSnapshot, readLatestBmcSnapshot, filterLatestBmcRows } from "./bmcCoverage.js";
import { readFormDRecoveryParent, buildFormDRecoveryCandidates, boundFormDRecovery } from "./formdRecovery.js";
const VER = "2.4.6";
const SEC_UA = "DWS-Public-Signals/2.0 (dennisl@dwsoffshorepartners.com)";
const DOT_UA = "DWS-Public-Signals/2.0";
const INDEXNOW_KEY = "e8c4f19b7a2d4c6e91f0b3a8d5e72c14";
const PAY = {
  dossier_15: "https://buy.stripe.com/14A00k2f4g9w47e1Aaak00c",
  backfill_49: "https://buy.stripe.com/eVqbJ2bPE0aygU03Iiak00d",
  motus_79mo: "https://buy.stripe.com/4gMcN69Hw1eC1Z67Yyak00e",
  formd_99mo: "https://buy.stripe.com/4gM3cwg5U6yW5bidiSak00f"
};
const BACKFILL_SCOPE_CONTRACT = {
  sku: CUSTOM_BACKFILL_SKU,
  price_usd: 49,
  checkout_url: PAY.backfill_49,
  supported_streams: ["motus", "bmc35", "formd", "awards"],
  max_rows_per_order: 5000,
  required_scope_syntax: "stream=<motus|bmc35|formd|awards> YYYY-MM-DD..YYYY-MM-DD [state=TX] [usdot=...] [cik=...] [naics=...]",
  examples: [
    "stream=motus state=TX 2026-12-01..2026-12-24",
    "stream=bmc35 state=CA 2026-12-20..2027-01-31",
    "stream=formd state=NY 2026-12-17..2026-12-24",
    "stream=awards state=VA 2026-12-10..2026-12-24"
  ],
  fulfillment_endpoint: "https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
  formats: ["csv", "json"],
};
const SKUS = new Set(["single_entity_dossier_15","custom_backfill_extract_49","motus_daily_feed_79mo","formd_daily_feed_99mo","institutional-archive-license"]);
// Exact existing public checkout contracts, verified against the live Stripe
// payment links (USD, no automatic tax or promotion codes). If a public link
// or price is changed, update this contract with the corresponding offer.
// Institutional licenses are separately negotiated; retain their legacy path.
const PUBLIC_CHECKOUT_CONTRACTS = new Map([
  ["single_entity_dossier_15", ["plink_1UnpBaJ19ihkTI27LmQe713O", "payment", 1500]],
  ["custom_backfill_extract_49", ["plink_1UnpCNJ19ihkTI27LtlTZUZS", "payment", 4900]],
  ["motus_daily_feed_79mo", ["plink_1UnpCNJ19ihkTI27eh118hjt", "subscription", 7900]],
  ["formd_daily_feed_99mo", ["plink_1UnpCNJ19ihkTI27maNqLaby", "subscription", 9900]],
]);
function matchesPublicCheckoutContract(session, sku, expired = false) {
  const contract = PUBLIC_CHECKOUT_CONTRACTS.get(sku);
  if (!contract) return sku === "institutional-archive-license";
  const [link, mode, cents] = contract;
  return session.metadata?.product_family === "dws_public_signals" &&
    session.payment_link === link && session.mode === mode &&
    session.amount_total === cents && session.currency === "usd" &&
    session.status === (expired ? "expired" : "complete") &&
    session.payment_status === (expired ? "unpaid" : "paid") &&
    typeof session.id === "string" && session.id.startsWith("cs_");
}
// Paid feed entitlements must match the advertised product. Retain the
// existing institutional archive scope; one-time dossier/backfill use their
// own validated fulfillment paths below.
const PAID_FEED_STREAMS = Object.freeze({
  motus_daily_feed_79mo: Object.freeze(["motus", "bmc35"]),
  formd_daily_feed_99mo: Object.freeze(["formd"]),
  "institutional-archive-license": Object.freeze(["motus", "bmc35", "formd", "awards"]),
});
const PAID_FEED_LABELS = Object.freeze({
  motus: "FMCSA MOTUS events", bmc35: "BMC-35 cancellations",
  formd: "SEC Form D filings", awards: "Federal prime awards",
});


const esc = v => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
const scopedBackfillNotice = stream => {
  const example = BACKFILL_SCOPE_CONTRACT.examples.find(x => x.startsWith("stream=" + stream + " "));
  return "<p class='m'>One stream, up to " + BACKFILL_SCOPE_CONTRACT.max_rows_per_order.toLocaleString("en-US") + " archived rows in CSV + JSON. Enter the required scope at checkout, e.g. <code>" + esc(example) + "</code>. Check <a href='/api/control-plane'>current archive coverage</a> first; unavailable records are not included.</p>";
};
const csv = v => { const raw = String(v ?? "").replace(/\r?\n/g," "); const s = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw; return /[",]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s; };
const ymdC = (d=0) => { const x = new Date(Date.now()-d*86400000); return x.getUTCFullYear()+String(x.getUTCMonth()+1).padStart(2,"0")+String(x.getUTCDate()).padStart(2,"0"); };
const ymdI = (d=0) => new Date(Date.now()-d*86400000).toISOString().slice(0,10);
const fmtD = s => { const c = String(s||"").replace(/[^0-9]/g,""); return c.length===8 ? c.slice(0,4)+"-"+c.slice(4,6)+"-"+c.slice(6,8) : String(s||""); };
const fmtUsd = n => { if(n==null||Number.isNaN(Number(n))) return "Indefinite"; const v=Number(n); return v>=1e9?"$"+(v/1e9).toFixed(2)+"B":v>=1e6?"$"+(v/1e6).toFixed(2)+"M":v>=1e3?"$"+Math.round(v).toLocaleString("en-US"):"$"+v; };
const chunk = (a,n) => { const o=[]; for(let i=0;i<a.length;i+=n) o.push(a.slice(i,i+n)); return o; };
const jsonR = (d,s=200,h={}) => new Response(JSON.stringify(d,null,2),{status:s,headers:{"content-type":"application/json; charset=utf-8","access-control-allow-origin":"*","cache-control":"public, max-age=60",...h}});
const htmlR = (b,s=200) => new Response(b,{status:s,headers:{"content-type":"text/html; charset=utf-8","x-content-type-options":"nosniff","referrer-policy":"strict-origin-when-cross-origin"}});

async function sha256(txt) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2,"0")).join("");
}

async function verifyStripeSig(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(sigHeader.split(",").map(kv => kv.split("=")));
  const ts = Number(parts.t), v1 = parts.v1;
  if (!ts || !v1 || Math.abs(Math.floor(Date.now()/1000) - ts) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ts + "." + rawBody));
  const expected = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2,"0")).join("");
  if (expected.length !== v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

const SOCRATA_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const SOCRATA_MAX_RETRY_WAIT_MS = 1500;
async function readBoundedSocrataJson(response, maxBytes) {
  const contentLength=Number(response.headers.get("content-length")??0);
  if(contentLength>maxBytes)throw new Error("Socrata bounded response size exceeded");
  if(!response.body)throw new Error("Socrata source body unavailable");
  const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let bytes=0,text="";
  try {
    while(true){
      const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;
      if(bytes>maxBytes){await reader.cancel();throw new Error("Socrata bounded response size exceeded")}
      text+=decoder.decode(value,{stream:true});
    }
    text+=decoder.decode();
    return JSON.parse(text);
  } finally {reader.releaseLock()}
}
async function socrata(ds, params, { maxRetries = 2, baseDelayMs = 300, maxResponseBytes = null } = {}) {
  const url = "https://data.transportation.gov/resource/" + ds + ".json?" + new URLSearchParams(params).toString();
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let r;
    try {
      r = await fetch(url, { headers: { "user-agent": DOT_UA, accept: "application/json" } });
    } catch (err) {
      if (attempt === maxRetries) throw err;
      await defaultSleep(baseDelayMs * (attempt + 1));
      continue;
    }
    if (r.ok) return maxResponseBytes==null ? r.json() : readBoundedSocrataJson(r,maxResponseBytes);
    const err = new Error("Socrata " + ds + " HTTP " + r.status);
    // Permanent HTTP failures must not fall into the network retry catch.
    if (!SOCRATA_RETRY_STATUSES.has(r.status) || attempt === maxRetries) throw err;
    const raw = r.headers.get("retry-after")?.trim();
    let wait = baseDelayMs * (attempt + 1);
    if (raw) {
      const delta = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
      if (delta >= 0) wait = Math.max(wait, delta);
    }
    // Never retry earlier than a provider's requested wait. Defer oversized waits
    // to the existing failed/retryable ingestion path rather than shortening them.
    if (wait > SOCRATA_MAX_RETRY_WAIT_MS) {
      err.message += "; deferred: Retry-After exceeds bounded in-run wait";
      throw err;
    }
    await defaultSleep(wait);
  }
  throw new Error("Socrata " + ds + " request failed");
}

async function putR2(env, prefix, text) {
  const hash = await sha256(text);
  const key = prefix + "/" + ymdI(0) + "/" + hash + ".json";
  if (!(await env.ARCHIVE.head(key))) {
    await env.ARCHIVE.put(key, text, { httpMetadata: { contentType: "application/json; charset=utf-8" }, customMetadata: { sha256: hash, observed_utc: new Date().toISOString() } });
  }
  return { hash, key };
}

async function upsertCursor(env, stream, date, offset, upTotal, ingTotal, failed, status, notes="") {
  const pct = upTotal > 0 ? Math.min(100, Math.round((ingTotal / upTotal) * 1000) / 10) : (status === "complete" || status === "ok" ? 100 : 0);
  await env.DB.prepare(
    "INSERT INTO ingestion_cursors VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(stream) DO UPDATE SET cursor_date=excluded.cursor_date, cursor_offset=excluded.cursor_offset, upstream_total=excluded.upstream_total, ingested_total=excluded.ingested_total, failed_count=excluded.failed_count, coverage_pct=excluded.coverage_pct, last_run_utc=excluded.last_run_utc, status=excluded.status, notes=excluded.notes"
  ).bind(stream, date, offset, upTotal, ingTotal, failed, pct, new Date().toISOString(), status, notes).run();
}

async function enrichDots(dots) {
  const cenM = new Map(), carM = new Map(), insM = new Map();
  for (const b of chunk(dots, 80)) {
    const inc = b.map(d => "'" + d + "'").join(",");
    const [cR, mR, iR] = await Promise.all([
      socrata("az4n-8mr2", { $select: "dot_number,legal_name,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind", $where: "dot_number in (" + inc + ")", $limit: "200" }).catch(() => []),
      socrata("inys-ebih", { $select: "usdot_number,docket_number,legal_name,bus_city,bus_state_code,bus_zip_code,min_cov_amount,bipd_file,bus_undeliverable_mail", $where: "usdot_number in (" + inc + ")", $limit: "250" }).catch(() => []),
      socrata("3uet-3z4i", { $select: "usdot_number,insurance_company_name,cancl_effective_date,max_cov_amount", $where: "usdot_number in (" + inc + ")", $order: "cancl_effective_date DESC", $limit: "300" }).catch(() => [])
    ]);
    for (const c of cR) if (c.dot_number) cenM.set(String(c.dot_number).trim(), c);
    for (const m of mR) if (m.usdot_number && (!carM.has(String(m.usdot_number).trim()) || m.legal_name)) carM.set(String(m.usdot_number).trim(), m);
    for (const i of iR) { const u = String(i.usdot_number||"").trim(); if (u && i.insurance_company_name && !insM.has(u)) insM.set(u, i); }
  }
  return { cenM, carM, insM };
}

// Stream 1A: COMPLETE FMCSA MOTUS RevokeSuspend + AuthHist (paginated to 100% since 2026-12-01)
async function harvestMotusComplete(env) {
  const started = new Date().toISOString();
  const runId = "motus-full-" + Date.now() + "-" + Math.random().toString(36).slice(2,6);
  try {
    const since = "20261201";
    const [revCnt, authCnt] = await Promise.all([
      socrata("e67p-xyd5", { $select: "count(*)", $where: "order1_serve_date >= '" + since + "'" }),
      socrata("dm5j-zc6c", { $select: "count(*)", $where: "status_change_date >= '" + since + "' AND op_auth_status = 'Active'" })
    ]);
    const upRev = Number(revCnt?.[0]?.count || 0), upAuth = Number(authCnt?.[0]?.count || 0);
    const revs = [], auths = [];
    for (let off = 0; off < Math.min(upRev, 2000); off += 500) {
      const p = await socrata("e67p-xyd5", { $where: "order1_serve_date >= '" + since + "'", $order: "order1_serve_date DESC", $limit: "500", $offset: String(off) });
      revs.push(...p); if (p.length < 500) break;
    }
    for (let off = 0; off < Math.min(upAuth, 2000); off += 500) {
      const p = await socrata("dm5j-zc6c", { $where: "status_change_date >= '" + since + "' AND op_auth_status = 'Active'", $order: "status_change_date DESC", $limit: "500", $offset: String(off) });
      auths.push(...p); if (p.length < 500) break;
    }
    const evs = [];
    for (const r of revs) if (r.usdot_number) evs.push({ k: "susp:"+r.usdot_number+":"+(r.docket_number||"")+":"+(r.order1_serve_date||""), t: "suspension_notice", dot: String(r.usdot_number).trim(), dock: r.docket_number||null, oat: r.op_auth_type||null, ed: fmtD(r.order1_serve_date), eff: fmtD(r.order1_effective_date), desc: r.order1_type_desc||"Operating Authority Involuntary Suspension Notice" });
    for (const a of auths) if (a.usdot_number) evs.push({ k: "auth:"+a.usdot_number+":"+(a.docket_number||"")+":"+(a.status_change_date||""), t: "new_authority", dot: String(a.usdot_number).trim(), dock: a.docket_number||null, oat: a.op_auth_type||null, ed: fmtD(a.status_change_date), eff: fmtD(a.status_change_date), desc: a.reason||"Operating Authority Granted Active" });

    const dots = [...new Set(evs.map(e => e.dot).filter(d => /^\d+$/.test(d)))];
    const { cenM, carM, insM } = await enrichDots(dots);
    const { hash, key } = await putR2(env, "motus-complete", JSON.stringify({ captured_utc: started, upstream: { upRev, upAuth }, fetched: evs.length, revs, auths }));
    const now = new Date().toISOString();
    const stmts = evs.map(e => {
      const c = cenM.get(e.dot)||{}, m = carM.get(e.dot)||{}, i = insM.get(e.dot)||{};
      const pu = c.power_units!=null&&Number.isFinite(Number(c.power_units))?Number(c.power_units):null;
      const dr = c.total_drivers!=null&&Number.isFinite(Number(c.total_drivers))?Number(c.total_drivers):null;
      const mc = m.min_cov_amount!=null&&Number.isFinite(Number(m.min_cov_amount))?Number(m.min_cov_amount):null;
      const bf = m.bipd_file!=null&&Number.isFinite(Number(m.bipd_file))?Number(m.bipd_file):null;
      return env.DB.prepare("INSERT INTO motus_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_key) DO UPDATE SET legal_name=COALESCE(excluded.legal_name,motus_events.legal_name),phy_city=COALESCE(excluded.phy_city,motus_events.phy_city),phy_state=COALESCE(excluded.phy_state,motus_events.phy_state),power_units=COALESCE(excluded.power_units,motus_events.power_units),incumbent_insurer=COALESCE(excluded.incumbent_insurer,motus_events.incumbent_insurer),last_seen_utc=excluded.last_seen_utc").bind(e.k,e.t,e.dot,e.dock||m.docket_number||null,c.legal_name||m.legal_name||null,e.oat,e.ed,e.eff,e.desc,c.phy_city||m.bus_city||null,c.phy_state||m.bus_state_code||null,c.phy_zip||m.bus_zip_code||null,pu,dr,c.add_date?fmtD(c.add_date):null,c.hm_ind||null,mc,bf,i.insurance_company_name||null,i.cancl_effective_date?fmtD(i.cancl_effective_date):null,m.bus_undeliverable_mail||null,now,now,hash,key);
    });
    for (const p of chunk(stmts, 50)) await env.DB.batch(p);
    const dbTot = (await env.DB.prepare("SELECT count(*) AS c FROM motus_events").first())?.c || 0;
    await upsertCursor(env, "fmcsa_motus_events", ymdI(0), evs.length, upRev + upAuth, dbTot, 0, "complete", "100% paginated since 2026-12-01");
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'fmcsa_motus_complete',?,?,?,?,'ok',NULL)").bind(runId,started,new Date().toISOString(),evs.length,stmts.length,key,hash).run();
    return { ok:true, upstream_total: upRev+upAuth, fetched: evs.length, db_total: dbTot, r2_key: key };
  } catch (err) {
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'fmcsa_motus_complete',0,0,NULL,NULL,'error',?)").bind(runId,started,new Date().toISOString(),String(err?.message||err)).run();
    return { ok:false, error:String(err?.message||err) };
  }
}

// Stream 1B: FMCSA pending cancellations — bounded current-source snapshot and missing-key-first ingestion.
async function harvestPendingCancels(env, batchLimit = 240) {
  const started = new Date().toISOString();
  const runId = "bmc35-" + Date.now() + "-" + Math.random().toString(36).slice(2,6);
  try {
    const todayC=ymdC(0), today=fmtD(todayC), where="cancl_effective_date >= '"+todayC+"'";
    const count=async()=>authoritativeCount(await socrata("3uet-3z4i",{$select:"count(*)",$where:where},{maxResponseBytes:8192}));
    const before=await count();
    const cur=await env.DB.prepare("SELECT cursor_offset, notes FROM ingestion_cursors WHERE stream='fmcsa_bmc35_pending'").first();
    const offset=bmcSnapshotOffset(before,cur);
    const rows=await socrata("3uet-3z4i",{$where:where,
      $order:"cancl_effective_date ASC, usdot_number ASC, policy_no ASC, insurance_company_name ASC, effective_date ASC, docket_number ASC",
      $limit:String(BMC_SNAPSHOT_LIMIT+1),$offset:String(offset)},{maxResponseBytes:BMC_MAX_RESPONSE_BYTES});
    const after=await count().catch(()=>null);
    const readKeys=async()=>{
      const result=await env.DB.prepare("SELECT cancel_key,last_seen_utc,docket_number,ins_form_code,ins_type_desc,insurance_company_name,max_cov_amount,effective_date FROM motus_pending_cancellations WHERE cancl_effective_date >= ? ORDER BY cancel_key LIMIT ?").bind(today,BMC_DB_KEY_LIMIT+1).all();
      if(!Array.isArray(result.results))throw new Error("BMC archive membership read unavailable");
      if(result.results.length<=BMC_DB_KEY_LIMIT)return result.results;
      const currentKeys=[...new Set(rows.map(r=>bmcArchiveKey(r,todayC)).filter(Boolean))];
      const reads=chunk(currentKeys,80).map(keys=>env.DB.prepare("SELECT cancel_key,last_seen_utc,docket_number,ins_form_code,ins_type_desc,insurance_company_name,max_cov_amount,effective_date FROM motus_pending_cancellations WHERE cancel_key IN ("+keys.map(()=>"?").join(",")+")").bind(...keys));
      const exact=[];
      for(const group of chunk(reads,25)){
        const resultBatch=await env.DB.batch(group);
        for(const row of resultBatch){if(!Array.isArray(row.results))throw new Error("BMC exact membership read unavailable");exact.push(...row.results)}
      }
      return exact;
    };
    const plan=buildBmcSnapshotPlan({rows,before,after,offset,todayC,knownRows:await readKeys(),batchLimit});
    // Full bounded official source response is retained before projection. Raw
    // variants sharing a normalized key are preserved even though D1 cannot
    // represent that collision without a separately reviewed schema change.
    const {hash,key}=await putR2(env,"bmc35-pending",JSON.stringify({
      schema:"bmc35-source-snapshot@1",scope_date:today,offset,count_before:before,count_after:after,
      snapshot_coherent:plan.coherent,source_rows_returned:rows.length,rows,
    }));
    const dots=[...new Set(plan.selected.map(x=>String(x.row.usdot_number).trim()))];
    const cenM=new Map();
    for(const b of chunk(dots,80)){
      const inc=b.map(d=>"'"+d+"'").join(",");
      const cR=await socrata("az4n-8mr2",{$select:"dot_number,legal_name,phy_city,phy_state,phy_zip,power_units,add_date,hm_ind",$where:"dot_number in ("+inc+")",$limit:"200"}).catch(()=>[]);
      for(const c of cR)if(c.dot_number)cenM.set(String(c.dot_number).trim(),c);
    }
    const now=new Date().toISOString();
    const stmts=plan.selected.map(({key:ck,row:r})=>{
      const dot=String(r.usdot_number).trim(),c=cenM.get(dot)||{};
      const pu=c.power_units!=null&&Number.isFinite(Number(c.power_units))?Number(c.power_units):null;
      const mc=r.max_cov_amount!=null&&Number.isFinite(Number(r.max_cov_amount))?Number(r.max_cov_amount):null;
      return env.DB.prepare("INSERT INTO motus_pending_cancellations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cancel_key) DO UPDATE SET docket_number=excluded.docket_number,legal_name=COALESCE(excluded.legal_name,motus_pending_cancellations.legal_name),phy_city=COALESCE(excluded.phy_city,motus_pending_cancellations.phy_city),phy_state=COALESCE(excluded.phy_state,motus_pending_cancellations.phy_state),phy_zip=COALESCE(excluded.phy_zip,motus_pending_cancellations.phy_zip),power_units=COALESCE(excluded.power_units,motus_pending_cancellations.power_units),ins_form_code=excluded.ins_form_code,ins_type_desc=excluded.ins_type_desc,insurance_company_name=excluded.insurance_company_name,max_cov_amount=excluded.max_cov_amount,effective_date=excluded.effective_date,last_seen_utc=excluded.last_seen_utc,source_sha256=excluded.source_sha256,r2_key=excluded.r2_key").bind(ck,dot,r.docket_number||null,c.legal_name||null,c.phy_city||null,c.phy_state||null,c.phy_zip||null,pu,c.add_date?fmtD(c.add_date):null,c.hm_ind||null,r.ins_form_code||null,r.ins_type_desc||null,r.policy_no||null,r.insurance_company_name||null,mc,r.effective_date?fmtD(r.effective_date):null,fmtD(r.cancl_effective_date),now,now,hash,key);
    });
    for(const p of chunk(stmts,50))await env.DB.batch(p);
    const measured=measureBmcSnapshot(plan,await readKeys());
    await upsertCursor(env,"fmcsa_bmc35_pending",today,measured.nextOffset,measured.rawTotal,measured.matching,
      plan.invalidRows+plan.collisionKeys.length+(after===null?1:0),measured.status,measured.notes);
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'fmcsa_bmc35_pending',?,?,?,?,'ok',NULL)").bind(runId,started,new Date().toISOString(),rows.length,stmts.length,key,hash).run();
    return {ok:true,offset,nextOff:measured.nextOffset,upstream_total:measured.rawTotal,db_total:measured.matching,
      selected:stmts.length,missing_eligible:measured.missing,changed_remaining:measured.changedRemaining,conflicting_keys:plan.collisionKeys.length,snapshot_coherent:plan.coherent,status:measured.status};
  } catch (err) {
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'fmcsa_bmc35_pending',0,0,NULL,NULL,'error',?)").bind(runId,started,new Date().toISOString(),String(err?.message||err)).run();
    // Preserve last evidenced counts and timestamp; a failed retrieval is not a clean zero.
    try { await env.DB.prepare("UPDATE ingestion_cursors SET status='error',notes=CASE WHEN instr(COALESCE(notes,''),'latest acquisition failed')>0 THEN notes ELSE substr(COALESCE(notes,''),1,1500) || ' | latest acquisition failed; prior coverage retained' END WHERE stream='fmcsa_bmc35_pending'").run() } catch {}
    return { ok:false, error:String(err?.message||err) };
  }
}

// Stream 2: closed-day SEC filing indexes, bounded provisional date-specific
// EFTS, exact accession membership and XML issuer validation.
async function formDArchiveRows(env, filings) {
  const rows=[];
  for(const b of chunk(filings.map(f=>f.adsh),80)){
    const result=await env.DB.prepare("SELECT accession_no,cik,file_date,form_type FROM form_d_filings WHERE accession_no IN ("+b.map(()=>"?").join(",")+")").bind(...b).all();
    if(result.success===false||!Array.isArray(result.results))throw new Error("Form D archive membership read failed");
    rows.push(...result.results);
  }
  return rows;
}
async function harvestFormDComplete(env, maxNew = 40) {
  const started = new Date().toISOString();
  const runId = "formd-full-" + Date.now() + "-" + Math.random().toString(36).slice(2,6);
  try {
    const startdt = ymdI(FORM_D_ROLLING_WINDOW_DAYS), enddt = ymdI(0);
    const indexResult = await fetchSecFormDWindow({ startdt, enddt, userAgent: SEC_UA });
    const filings = indexResult.filings;
    const current=f=>f.fd>=startdt&&f.fd<=enddt;
    const currentKeys=new Set(filings.filter(current).map(f=>f.adsh));
    const parent=await readFormDRecoveryParent(env,startdt,new Date(started));
    const recovery=buildFormDRecoveryCandidates(parent,filings,indexResult.conflictingAccessions,startdt);
    const priorRows=await formDArchiveRows(env,[...filings,...recovery.candidates]);
    const before=formDArchiveMembership(filings,priorRows);
    const priorRecovery=formDArchiveMembership(recovery.candidates,priorRows);
    const boundedRecovery=boundFormDRecovery(priorRecovery.missing);
    const recoveryContinuityLimited=parent.state!=="verified_prior_receipt"||parent.snapshot?.recovery_continuity_limited===true||boundedRecovery.overflow>0;
    // Oldest unacquired filings first so the rolling window doesn't strand them;
    // reserve up to five of the existing request budget for late historical records.
    const previous=await env.DB.prepare("SELECT notes FROM ingestion_cursors WHERE stream='sec_form_d'").first();
    const attempt=selectFormDWindowAttempt([...before.missing,...boundedRecovery.candidates],startdt,enddt,maxNew,previous?.notes);
    const todo=indexResult.rateLimited?[]:attempt.todo;
    const dCount = filings.filter(x => current(x)&&x.ft === "D").length;
    const daCount = filings.filter(x => current(x)&&x.ft === "D/A").length;
    const { hash, key } = await putR2(env, "form-d-index", JSON.stringify({
      schema:"formd-window-membership@2",
      captured_utc: started,startdt,enddt,source_mode:indexResult.sourceMode,
      partial_index:indexResult.partialIndex,index_warning:indexResult.indexWarning,
      coverage_basis:indexResult.coverageBasis,upstream_total:indexResult.upstreamTotal,
      unique_adsh:filings.length,form_d_count:dCount,form_da_count:daCount,
      source_days:indexResult.days,source_conflicting_accessions:indexResult.conflictingAccessions,
      remaining_before:before.missing.length,recovery_state:parent.state,recovery_continuity_limited:recoveryContinuityLimited,recovery_parent_sha256:parent.sha||null,
      recovery_candidates:boundedRecovery.candidates,recovery_overflow:boundedRecovery.overflow,
      recovery_conflicts:recovery.conflicts+priorRecovery.conflicting.length,observed_archive_conflicts:priorRows.filter(r=>before.conflicting.includes(r.accession_no)),
      // Exact source candidate membership; source-day observations preserve
      // alternative dates, including earlier-date filings disseminated later.
      filings:filings.map(({adsh,cik,cikCandidates,fd,ft,disseminationDay})=>({adsh,cik,cikCandidates,fd,ft,disseminationDay})),
    }));
    const now = new Date().toISOString();
    const stmts = [];
    let failed = 0;
    let lastCurrentAttempt=String(previous?.notes||"").match(/(?:^|, )current_attempt_after=([0-9-]+\|[0-9-]+)/)?.[1]||"";
    let lastLateAttempt=String(previous?.notes||"").match(/(?:^|, )late_attempt_after=([0-9-]+\|[0-9-]+)/)?.[1]||"";
    for (let i = 0; i < todo.length; i++) {
      const it = todo[i];
      if(current(it))lastCurrentAttempt=it.fd+"|"+it.adsh;else lastLateAttempt=it.fd+"|"+it.adsh;
      await defaultSleep(SEC_POLITE_DELAY_MS);
      const xUrl = "https://www.sec.gov/Archives/edgar/data/" + it.cik + "/" + it.adsh.replace(/-/g,"") + "/primary_doc.xml";
      try {
        const xr = await fetchWithSecRetry(xUrl,{"user-agent":SEC_UA,accept:"application/xml,text/xml"},{maxRetries:1,baseDelayMs:250});
        if(!xr.ok){failed++;if(xr.status===429){indexResult.rateLimited=true;break;}continue;}
        const source=await readBoundedSecText(xr,2*1024*1024);
        const witness=validateFormDXml(source.text,it);
        if(!witness){failed++;continue;}
        const parsed=witness.parsed;
        stmts.push(env.DB.prepare("INSERT OR IGNORE INTO form_d_filings VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(it.adsh,witness.cik,it.fd,it.ft,parsed.entityName,parsed.entityType,parsed.state,parsed.city,parsed.industryGroup,parsed.totalOfferingUsd,parsed.totalSoldUsd,parsed.minInvestmentUsd,parsed.firstSaleDate,parsed.leadRelatedPerson,parsed.hasSalesComp,xUrl,now,source.sha256,key));
      } catch { failed++; }
    }
    let inserted=0;
    if(stmts.length){
      const writes=await env.DB.batch(stmts);
      inserted=writes.reduce((n,w)=>n+(Number(w.meta?.changes)||0),0);
    }
    const afterRows=await formDArchiveRows(env,[...filings,...boundedRecovery.candidates]);
    const after=formDArchiveMembership(filings,afterRows);
    const recoveryAfter=formDArchiveMembership(boundedRecovery.candidates,afterRows);
    const matchedCurrent=after.matched.filter(id=>currentKeys.has(id)).length;
    const missingCurrent=after.missing.filter(current).length;
    const conflictCurrent=after.conflicting.filter(id=>currentKeys.has(id)).length;
    const dbTotal=(await env.DB.prepare("SELECT count(*) AS c FROM form_d_filings").first())?.c||0;
    const lateCandidates=filings.length-currentKeys.size;
    const cursorNotes="mode="+indexResult.sourceMode+", window="+startdt+".."+enddt+
      ", coverage_basis="+indexResult.coverageBasis+", observed_window_accessions="+currentKeys.size+
      ", matched_window_accessions="+matchedCurrent+", remaining="+missingCurrent+", archive_conflicts="+conflictCurrent+
      ", late_disseminated_accessions="+lateCandidates+", late_missing="+(after.missing.length-missingCurrent)+
      ", late_archive_conflicts="+(after.conflicting.length-conflictCurrent)+", source_conflicts="+indexResult.conflictingAccessions.length+
      ", master_days="+indexResult.days.filter(d=>d.source==="sec_daily_master"&&d.complete).length+
      ", provisional_days="+indexResult.days.filter(d=>!d.complete).length+", rate_limited="+indexResult.rateLimited+", current_attempt_after="+lastCurrentAttempt+", late_attempt_after="+lastLateAttempt+", recovery_state="+parent.state+", recovery_continuity_limited="+recoveryContinuityLimited+", recovery_pending="+recoveryAfter.missing.length+", recovery_overflow="+boundedRecovery.overflow+", recovery_conflicts="+(recovery.conflicts+priorRecovery.conflicting.length+recoveryAfter.conflicting.length)+", indexed_D="+dCount+", indexed_DA="+daCount+
      (indexResult.indexWarning?", warn="+indexResult.indexWarning:"");
    const state=indexResult.partialIndex||indexResult.rateLimited||after.conflicting.length?"partial":missingCurrent>0?"draining":"complete";
    await upsertCursor(env,"sec_form_d",enddt,matchedCurrent,currentKeys.size,matchedCurrent,failed+after.conflicting.length+indexResult.conflictingAccessions.length,state,cursorNotes);
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'sec_form_d_complete',?,?,?,?,'ok',?)").bind(runId,started,new Date().toISOString(),filings.length,inserted,key,hash,indexResult.indexWarning).run();
    return {ok:true,source_mode:indexResult.sourceMode,unique_upstream:filings.length,upstream_total:currentKeys.size,
      parsed_new:inserted,failed,window_db_total:matchedCurrent,db_total:dbTotal,remaining:missingCurrent,
      archive_conflicts:after.conflicting.length,late_candidates:lateCandidates,recovery_completed:recoveryAfter.matched.length,recovery_pending:recoveryAfter.missing.length,recovery_overflow:boundedRecovery.overflow,recovery_state:parent.state,recovery_continuity_limited:recoveryContinuityLimited,index_warning:indexResult.indexWarning};
  } catch (err) {
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'sec_form_d_complete',0,0,NULL,NULL,'error',?)").bind(runId,started,new Date().toISOString(),String(err?.message||err)).run();
    try{await env.DB.prepare("UPDATE ingestion_cursors SET status='error',notes=CASE WHEN instr(COALESCE(notes,''),'latest acquisition failed')>0 THEN notes ELSE substr(COALESCE(notes,''),1,1500)||' | latest acquisition failed; prior coverage retained' END WHERE stream='sec_form_d'").run()}catch{}
    return {ok:false,error:String(err?.message||err)};
  }
}

// Stream 3: USAspending.gov SMB/Mid-Market Federal Prime Awards ($250k - $25M)
async function harvestFederalAwards(env) {
  const started = new Date().toISOString();
  const runId = "awards-" + Date.now() + "-" + Math.random().toString(36).slice(2,6);
  try {
    const startDt = ymdI(14), endDt = ymdI(0);
    const r = await fetch("https://api.usaspending.gov/api/v2/search/spending_by_award/", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": DOT_UA },
      body: JSON.stringify({
        fields: ["Award ID","Recipient Name","Start Date","Award Amount","Awarding Agency","Place of Performance State Code","NAICS Code","Description"],
        filters: { time_period: [{ start_date: startDt, end_date: endDt }], award_type_codes: ["A","B","C","D"], award_amounts: [{ lower_bound: 250000, upper_bound: 25000000 }] },
        limit: 100, page: 1, sort: "Start Date", order: "desc"
      })
    });
    if (!r.ok) throw new Error("USAspending HTTP " + r.status);
    const text = await r.text();
    const rows = JSON.parse(text)?.results || [];
    const { hash, key } = await putR2(env, "usaspending-awards", text);
    const now = new Date().toISOString();
    const stmts = rows.filter(x => x["Award ID"] && x["Recipient Name"]).map(x =>
      env.DB.prepare("INSERT OR IGNORE INTO federal_awards VALUES (?,?,?,?,?,?,?,?,?,?,?)").bind(String(x["Award ID"]),String(x["Recipient Name"]),String(x["Start Date"]||endDt),Number(x["Award Amount"]||0),x["Awarding Agency"]||null,x["Place of Performance State Code"]||null,x["NAICS Code"]||null,String(x["Description"]||"").slice(0,500),now,hash,key)
    );
    for (const p of chunk(stmts, 50)) await env.DB.batch(p);
    const dbTot = (await env.DB.prepare("SELECT count(*) AS c FROM federal_awards").first())?.c || 0;
    await upsertCursor(env, "usaspending_awards_250k_25m", endDt, rows.length, rows.length, dbTot, 0, "ok", "14-day rolling $250k-$25M commercial prime awards");
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'usaspending_awards',?,?,?,?,'ok',NULL)").bind(runId,started,new Date().toISOString(),rows.length,stmts.length,key,hash).run();
    return { ok:true, fetched: rows.length, db_total: dbTot };
  } catch (err) {
    await env.DB.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'usaspending_awards',0,0,NULL,NULL,'error',?)").bind(runId,started,new Date().toISOString(),String(err?.message||err)).run();
    return { ok:false, error:String(err?.message||err) };
  }
}

async function lookupDot(usdot) {
  const c = String(usdot||"").replace(/[^0-9]/g,"");
  if (!c || c.length > 10) return null;
  const [cen, car, rev, ih, ai] = await Promise.all([
    socrata("az4n-8mr2", { $select: "dot_number,legal_name,dba_name,phy_street,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind,classdef", $where: "dot_number='" + c + "'", $limit: "5" }).catch(()=>[]),
    socrata("inys-ebih", { $where: "usdot_number='" + c + "'", $limit: "10" }).catch(()=>[]),
    socrata("e67p-xyd5", { $where: "usdot_number='" + c + "'", $order: "order1_serve_date DESC", $limit: "10" }).catch(()=>[]),
    socrata("3uet-3z4i", { $where: "usdot_number='" + c + "'", $order: "cancl_effective_date DESC", $limit: "10" }).catch(()=>[]),
    socrata("x96h-evps", { $where: "usdot_number='" + c + "'", $limit: "10" }).catch(()=>[])
  ]);
  if (!cen.length && !car.length && !rev.length && !ai.length) return { found: false, usdot_number: c };
  return { found: true, usdot_number: c, queried_utc: new Date().toISOString(), source: "US DOT FMCSA MOTUS (data.transportation.gov)", census: cen[0]||null, authorities: car, active_insurance: ai, pending_or_recent_suspensions: rev, insurance_history: ih };
}

function classifySignalsTraffic(req, toolName = null) {
  return classifySignalsTrafficWithTool(req, toolName);
}

function inferSignalsHostHint(req) {
  const ua = ((req && req.headers && req.headers.get("user-agent")) || "").toLowerCase();
  if (/antigravity/.test(ua)) return "google_antigravity";
  if (/chatgpt|openai/.test(ua)) return "chatgpt";
  if (/claude|anthropic/.test(ua)) return "claude";
  if (/cursor/.test(ua)) return "cursor";
  if (/copilot|vscode/.test(ua)) return "copilot_vscode";
  if (/gemini/.test(ua)) return "gemini";
  if (/grok/.test(ua)) return "grok";
  return "generic";
}

async function recordSignalsTelemetry(env, eventType, toolName, req) {
  try {
    if (!env || !env.DB || typeof env.DB.prepare !== "function") return;
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS mcp_telemetry_events (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_utc TEXT NOT NULL, event_type TEXT NOT NULL, tool_name TEXT, traffic_class TEXT NOT NULL, host_hint TEXT)").run();
    const safeTool = toolName ? String(toolName).replace(/[^a-z0-9_]/gi, "").slice(0, 64) : null;
    await env.DB.prepare("INSERT INTO mcp_telemetry_events (observed_utc, event_type, tool_name, traffic_class, host_hint) VALUES (?,?,?,?,?)").bind(new Date().toISOString(), String(eventType).slice(0, 48), safeTool, classifySignalsTraffic(req, safeTool), inferSignalsHostHint(req)).run();
  } catch {
    // Strictly fail-open: telemetry errors never interrupt public MCP or discovery traffic.
  }
}

async function getSignalsTelemetrySummary(env) {
  const empty = { organic_external: 0, excluded: 0, directory_probe_calls: 0, substantive_tool_calls_organic: 0, by_event_type_organic: {}, by_tool_organic: {} };
  try {
    if (!env || !env.DB || typeof env.DB.prepare !== "function") return empty;
    const [tot, byEvent, byTool, recentCalls] = await Promise.all([
      env.DB.prepare("SELECT traffic_class, count(*) AS c FROM mcp_telemetry_events GROUP BY traffic_class").all(),
      env.DB.prepare("SELECT event_type, count(*) AS c FROM mcp_telemetry_events WHERE traffic_class='organic_external' GROUP BY event_type").all(),
      env.DB.prepare("SELECT tool_name, count(*) AS c FROM mcp_telemetry_events WHERE traffic_class='organic_external' AND tool_name IS NOT NULL GROUP BY tool_name").all(),
      env.DB.prepare("SELECT observed_utc, tool_name FROM mcp_telemetry_events WHERE traffic_class='organic_external' AND event_type='tools_call' AND tool_name IS NOT NULL ORDER BY observed_utc DESC LIMIT 2000").all(),
    ]);
    return summarizeTelemetryRows({
      trafficRows: tot?.results || [],
      eventTypeRows: byEvent?.results || [],
      toolRows: byTool?.results || [],
      callRows: recentCalls?.results || [],
    });
  } catch {
    return empty;
  }
}

async function recordFunnelEvent(env, { stage, sku = null, sourceTool = null, continuationId = null, req = null, trafficClassOverride = null }) {
  try {
    if (!env || !env.DB || typeof env.DB.prepare !== "function") return;
    if (!isValidFunnelStage(stage)) return;
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS commercial_funnel_events (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_utc TEXT NOT NULL, stage TEXT NOT NULL, sku TEXT, source_tool TEXT, continuation_id TEXT, traffic_class TEXT NOT NULL, host_hint TEXT)",
    ).run();
    const safeSku = sku ? String(sku).replace(/[^a-z0-9_-]/gi, "").slice(0, 64) : null;
    const safeTool = sourceTool ? String(sourceTool).replace(/[^a-z0-9_]/gi, "").slice(0, 64) : null;
    const safeCid = sanitizeContinuationId(continuationId);
    const trafficClass = trafficClassOverride || classifySignalsTraffic(req, safeTool);
    const hostHint = req ? inferSignalsHostHint(req) : "webhook_or_system";
    await env.DB.prepare(
      "INSERT INTO commercial_funnel_events (observed_utc, stage, sku, source_tool, continuation_id, traffic_class, host_hint) VALUES (?,?,?,?,?,?,?)",
    ).bind(new Date().toISOString(), stage, safeSku, safeTool, safeCid, trafficClass, hostHint).run();
  } catch {
    // Strictly fail-open: funnel instrumentation never interrupts MCP, checkout, or fulfillment.
  }
}

async function getCommercialFunnelSummary(env, telemetrySummary, paymentSummary) {
  try {
    if (!env || !env.DB || typeof env.DB.prepare !== "function") {
      return summarizeCommercialFunnel({ telemetrySummary, paymentSummary });
    }
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS commercial_funnel_events (id INTEGER PRIMARY KEY AUTOINCREMENT, observed_utc TEXT NOT NULL, stage TEXT NOT NULL, sku TEXT, source_tool TEXT, continuation_id TEXT, traffic_class TEXT NOT NULL, host_hint TEXT)",
    ).run();
    const [stagesRes, bySkuRes, byToolRes, attribution] = await Promise.all([
      env.DB.prepare("SELECT stage, count(*) AS c FROM commercial_funnel_events WHERE traffic_class='organic_external' GROUP BY stage").all(),
      env.DB.prepare("SELECT sku, stage, count(*) AS c FROM commercial_funnel_events WHERE traffic_class='organic_external' AND sku IS NOT NULL GROUP BY sku, stage").all(),
      env.DB.prepare("SELECT source_tool, stage, count(*) AS c FROM commercial_funnel_events WHERE traffic_class='organic_external' AND source_tool IS NOT NULL GROUP BY source_tool, stage").all(),
      // Count each tracked SKU journey once, preserving strict stage ordering even on repeat clicks or repeat purchases.
      env.DB.prepare(`
        WITH journeys AS (
          SELECT continuation_id, sku,
            MIN(CASE WHEN stage='OFFER_PRESENTED' THEN id END) AS offered,
            MIN(CASE WHEN stage='CHECKOUT_REDIRECTED' THEN id END) AS redirected,
            MIN(CASE WHEN stage='CHECKOUT_STARTED' THEN id END) AS started,
            MIN(CASE WHEN stage='CHECKOUT_EXPIRED' THEN id END) AS expired,
            MAX(CASE WHEN stage='PAYMENT_CONFIRMED' THEN id END) AS paid
          FROM commercial_funnel_events
          WHERE traffic_class='organic_external' AND continuation_id IS NOT NULL AND sku IS NOT NULL
          GROUP BY continuation_id, sku
        )
        SELECT
          COUNT(redirected) AS redirects,
          COUNT(started) AS starts,
          COUNT(CASE WHEN expired > started THEN 1 END) AS expired,
          COUNT(CASE WHEN paid > started THEN 1 END) AS converted,
          COUNT(CASE WHEN paid > started AND started > offered THEN 1 END) AS from_offer
        FROM journeys
      `).first(),
    ]);
    return summarizeCommercialFunnel({
      attribution,
      funnelRows: stagesRes?.results || [],
      bySkuRows: bySkuRes?.results || [],
      byToolRows: byToolRes?.results || [],
      telemetrySummary,
      paymentSummary,
    });
  } catch {
    return summarizeCommercialFunnel({ telemetrySummary, paymentSummary });
  }
}


const ARCHIVE_STREAM_LABELS = [
  ["fmcsa_motus_events", "MOTUS"],
  ["fmcsa_bmc35_pending", "BMC-35"],
  ["sec_form_d", "SEC Form D"],
  ["usaspending_awards_250k_25m", "Federal awards"],
];
function archiveCoverageBlock(cursors, streams = ARCHIVE_STREAM_LABELS.map(([id]) => id)) {
  const labels = ARCHIVE_STREAM_LABELS.filter(([id]) => streams.includes(id)).map(([stream, label]) => {
    const status = cursors.find(c => c.stream === stream)?.status;
    const detail = status === "complete" ? "tracked window reported complete"
      : status === "draining" ? "acquisition incomplete"
      : status === "partial" ? "source or normalization coverage partial"
      : status === "ok" ? "bounded acquisition reported OK"
      : status ? "coverage requires verification" : "status unknown";
    return esc(label + ": " + detail);
  });
  return "<div class='c' style='margin-bottom:16px'><strong>Current archive coverage</strong><p class='m'>"+labels.join(" · ")+"</p><p class='m'>Purchases include available archived records within the selected scope, not unavailable upstream data. <a href='/api/control-plane'>Check coverage and source windows before ordering.</a></p></div>";
}
async function directArchiveCoverage(env, streams) {
  // Read only the tiny status index, not all traffic/payment/harvest summaries.
  let cursors = [];
  try {
    cursors = (await env.DB.prepare("SELECT stream,status FROM ingestion_cursors ORDER BY stream").all()).results || [];
  } catch { /* An unavailable cursor is unknown coverage, not complete. */ }
  return archiveCoverageBlock(cursors, streams);
}
async function archivedDotPurchase(env, dot) {
  // A live lookup is not necessarily represented in the historical SKU.
  // Match the same normalized numeric key as the USDOT-prefixed dossier lookup.
  try {
    const row = await env.DB.prepare("SELECT (EXISTS(SELECT 1 FROM motus_events WHERE CAST(usdot_number AS INTEGER)=?) OR EXISTS(SELECT 1 FROM motus_pending_cancellations WHERE CAST(usdot_number AS INTEGER)=?)) AS matched").bind(Number(dot), Number(dot)).first();
    if (row?.matched) return "<div class='m'>Archived match: <strong>USDOT "+esc(Number(dot))+"</strong>. Enter this exact reference at checkout.</div><a class='btn' href='"+PAY.dossier_15+"'>Buy Instant Dossier &rarr;</a>";
    return "<div class='m'>No matching archived records for this USDOT. The live lookup alone does not make the $15 archived dossier available.</div>";
  } catch {
    return "<div class='m'>Archive match could not be verified. Do not order an archived dossier until coverage is confirmed.</div>";
  }
}
async function getStats(env) {
  const [m, f, ms, ma, bmc, aw, pay, curs, runs, tel] = await Promise.all([
    env.DB.prepare("SELECT count(*) AS c, max(event_date) AS d FROM motus_events").first(),
    env.DB.prepare("SELECT count(*) AS c, max(file_date) AS d, sum(COALESCE(total_offering_usd,0)) AS s FROM form_d_filings").first(),
    env.DB.prepare("SELECT count(*) AS c FROM motus_events WHERE event_type='suspension_notice'").first(),
    env.DB.prepare("SELECT count(*) AS c FROM motus_events WHERE event_type='new_authority'").first(),
    env.DB.prepare("SELECT count(*) AS c FROM motus_pending_cancellations").first(),
    env.DB.prepare("SELECT count(*) AS c, sum(COALESCE(award_amount_usd,0)) AS s FROM federal_awards").first(),
    env.DB.prepare("SELECT count(*) AS cnt, COALESCE(sum(amount_cents - refunded_cents),0) AS net_cents FROM realized_payments WHERE payment_status='paid'").first(),
    env.DB.prepare("SELECT * FROM ingestion_cursors ORDER BY stream").all(),
    env.DB.prepare("SELECT source,finished_at,records_upserted,payload_sha256,status FROM harvest_runs ORDER BY started_at DESC LIMIT 8").all(),
    getSignalsTelemetrySummary(env)
  ]);
  const paymentSummary = { paid_orders: pay?.cnt||0, realized_cash_usd: (pay?.net_cents||0) / 100 };
  const commercial_funnel = await getCommercialFunnelSummary(env, tel, paymentSummary);
  return {
    motus_total: m?.c||0, motus_latest: m?.d||null, motus_susp: ms?.c||0, motus_auth: ma?.c||0,
    bmc35_pending: bmc?.c||0,
    bmc35_archive_records: bmc?.c||0,
    bmc35_count_semantics:"Historical archive records, not current source membership",
    formd_total: f?.c||0, formd_latest: f?.d||null, formd_usd: f?.s||0,
    awards_total: aw?.c||0, awards_usd: aw?.s||0,
    paid_orders: paymentSummary.paid_orders, realized_cash_usd: paymentSummary.realized_cash_usd,
    cursors: (curs?.results||[]).map(projectFormDCursor), runs: runs?.results||[],
    mcp_telemetry: tel,
    commercial_funnel,
  };
}

function page(title, desc, body, nav="home") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><style>:root{--bg:#090d16;--s:#111827;--s2:#172033;--b:#243047;--i:#f1f5f9;--m:#94a3b8;--a:#38bdf8;--g:#10b981}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--i);font:15px/1.55 system-ui,-apple-system,sans-serif}a{color:var(--a);text-decoration:none}a:hover{text-decoration:underline}header{border-bottom:1px solid var(--b);background:#0c1220;position:sticky;top:0;z-index:10}.w{max-width:1180px;margin:0 auto;padding:0 20px}nav{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding:14px 0}.nav{display:flex;flex-wrap:wrap;gap:16px;font-size:14px}.nav a.on{color:#fff;font-weight:700;border-bottom:2px solid var(--a)}main{padding:26px 0 54px}h1{font-size:27px;margin:8px 0 10px}h2{font-size:19px;margin:26px 0 10px}p.lead{color:var(--m);max-width:820px;margin:0 0 20px}.g{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;margin-bottom:20px}.c{background:var(--s);border:1px solid var(--b);border-radius:10px;padding:16px}.k{font-size:25px;font-weight:700;margin:4px 0}.m{color:var(--m);font-size:13px}.p{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;font-weight:600;background:var(--s2);border:1px solid var(--b)}.p.d{color:#fda4af;border-color:#881337;background:#4c0519}.p.o{color:#6ee7b7;border-color:#065f46;background:#022c22}.p.w{color:#fcd34d;border-color:#78350f;background:#451a03}table{width:100%;border-collapse:collapse;font-size:13.5px;background:var(--s);border:1px solid var(--b)}th,td{text-align:left;padding:9px 11px;border-bottom:1px solid var(--b);vertical-align:top}th{background:var(--s2);color:var(--m);font-size:11.5px;text-transform:uppercase}.sc{overflow-x:auto;border-radius:8px}.btn{display:inline-block;background:var(--a);color:#06121f;font-weight:700;padding:8px 14px;border-radius:7px;border:none;cursor:pointer;font-size:14px}.btn.s{background:var(--s2);color:var(--i);border:1px solid var(--b)}form.in{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}input,select{background:#0b1220;color:var(--i);border:1px solid var(--b);border-radius:7px;padding:8px 11px;font:inherit}footer{border-top:1px solid var(--b);padding:20px 0;color:var(--m);font-size:12.5px}code{background:var(--s2);padding:2px 5px;border-radius:4px;font-size:12.5px}</style></head><body><header><div class="w"><nav><a style="font-weight:700;color:#fff" href="/">DWS PUBLIC SIGNALS</a><div class="nav"><a href="/" class="${nav==="home"?"on":""}">Offers &amp; Live Feeds</a><a href="/motus" class="${nav==="motus"?"on":""}">FMCSA MOTUS</a><a href="/form-d" class="${nav==="formd"?"on":""}">SEC Form D</a><a href="/awards" class="${nav==="awards"?"on":""}">Federal Awards</a><a href="/participation" class="${nav==="part"?"on":""}">Participation Graph</a><a href="https://estcheck.com/">EstCheck &rarr;</a></div></nav></div></header><main class="w">${body}</main><footer><div class="w">DWS Offshore Fund / EstCheck. Official US DOT FMCSA MOTUS, US SEC EDGAR, and USAspending.gov public records archived with SHA-256 receipts. Bulk exports omit personal phones/emails for TCPA hygiene. Not a consumer reporting agency; not for FCRA-regulated personal eligibility decisions.</div></footer></body></html>`;
}

async function dossier(env,raw){
  const target=String(raw??"").trim();
  if(!target || target.length>180) return null;
  const match=/^(?:(USDOT|DOT|CIK)[\s:#-]*)?0*(\d{1,10})$/i.exec(target);
  const prefix=match?.[1]?.toUpperCase(), id=match?.[2];
  const groups=[];
  async function collect(stream,table,col,value,field){
    const rows=(await env.DB.prepare("SELECT * FROM "+table+" WHERE "+col+" = ?").bind(value).all()).results;
    if(rows.length) groups.push({stream,field,rows});
  }
  if(id && prefix!=="CIK"){
    await collect("motus","motus_events","CAST(usdot_number AS INTEGER)",Number(id),"usdot_number");
    await collect("bmc35","motus_pending_cancellations","CAST(usdot_number AS INTEGER)",Number(id),"usdot_number");
  }
  if(!prefix || prefix==="CIK"){
    await collect("formd","form_d_filings",id?"CAST(cik AS INTEGER)":"trim(entity_name) COLLATE NOCASE",id?Number(id):target,"cik");
  }
  const keys=new Set(groups.flatMap(g=>g.rows.map(row=>g.field+":"+Number(row[g.field]))));
  if(keys.size!==1 || !groups.length || groups.some(g=>g.rows.some(row=>!(Number(row[g.field])>0)))) return null;
  const key=[...keys][0].split(":");
  return {reference:(key[0]==="cik"?"CIK ":"USDOT ")+key[1],groups};
}
async function dossierResponse(env,rec,format){
  const data=await dossier(env,(rec.custom_input||"").replace(/^entity_target=/,""));
  const headers={"cache-control":"private, no-store","referrer-policy":"no-referrer"};
  if(!data) return jsonR({error:"No unique archived match. Contact support for manual review or a refund."},422,headers);
  const rows=data.groups.flatMap(g=>g.rows.map(r=>({...r,source_stream:g.stream})));
  let response;
  if(format==="json") response=jsonR({reference:data.reference,count:rows.length,rows},200,headers);
  else {
    const cols=[...new Set(rows.flatMap(r=>Object.keys(r)))];
    const cell=v=>csv(typeof v==="string" && /^\s*[=+@-]/.test(v)?"'"+v:v);
    response=new Response([cols.join(","),...rows.map(r=>cols.map(k=>cell(r[k])).join(","))].join("\r\n"),{headers:{...headers,"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=dossier.csv"}});
  }
  await env.DB.prepare("UPDATE realized_payments SET fulfilled_at=COALESCE(fulfilled_at,?) WHERE fulfillment_token=?").bind(new Date().toISOString(),rec.fulfillment_token).run();
  return response;
}
const SIGNALS_UI_URI = "ui://estcheck/signals-explorer.html";
const SIGNALS_UI_MIME = "text/html;profile=mcp-app";
const SIGNALS_UI_META = {
  ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true },
  "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] },
};
const SIGNALS_TOOL_META = {
  ui: { resourceUri: SIGNALS_UI_URI },
  "openai/outputTemplate": SIGNALS_UI_URI,
};
const SIGNALS_PROMPTS = [
  {
    name: "verify_motor_carrier_motus",
    title: "Verify Motor Carrier Insurance & Authority",
    description: "Run a live post-L&I FMCSA MOTUS check on a USDOT number for active BIPD insurance, pending BMC-35 cancellations, and suspension notices.",
    arguments: [{ name: "usdot", description: "US DOT carrier number", required: true }],
  },
  {
    name: "audit_sec_form_d_issuer",
    title: "Audit SEC Form D Private Placement",
    description: "Query XML-parsed SEC EDGAR Form D / D-A filings and check dossier coverage for a CIK or exact issuer name.",
    arguments: [{ name: "target", description: "SEC CIK or exact issuer name", required: true }],
  },
  {
    name: "screen_federal_contractor_awards",
    title: "Screen Federal Contractor Prime Awards",
    description: "Find recent $250k-$25M federal prime contract awards by state or dollar floor from USAspending.gov.",
    arguments: [{ name: "state", description: "Optional 2-letter state code", required: false }],
  },
];
const SIGNALS_EXPLORER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EstCheck Public Commercial Signals Terminal</title>
<style>
:root{--bg:#0b0f17;--s:#121826;--s2:#182132;--b:rgba(241,245,249,.14);--i:#f1f5f9;--m:#94a3b8;--a:#38bdf8;--r:#d39891;--amb:#f59e0b;--ambBg:rgba(245,158,11,.12);--ok:#34d399;color-scheme:dark light}
@media(prefers-color-scheme:light){:root{--bg:#f8fafc;--s:#fff;--s2:#f1f5f9;--b:rgba(15,23,42,.14);--i:#0f172a;--m:#475569;--a:#0369a1;--r:#8f4740;--amb:#b45309;--ambBg:rgba(217,119,6,.10);--ok:#047857}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--i);font:12.5px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.wrap{padding:12px;max-width:100%}
.hdr{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;border-bottom:1px solid var(--b);padding-bottom:8px;margin-bottom:8px}
.brand{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:var(--a);font-weight:700}
h1{margin:2px 0 0;font-size:15px}
.meta{font-size:11px;color:var(--m);border:1px solid var(--b);padding:2px 6px;border-radius:3px}
.banner{background:var(--ambBg);border:1px solid var(--amb);color:var(--i);padding:6px 9px;border-radius:4px;font-size:11.5px;margin-bottom:8px}
.banner strong{color:var(--amb)}
.bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px}
.btn{background:var(--s);color:var(--i);border:1px solid var(--b);border-radius:3px;padding:4px 9px;font-size:11.5px;cursor:pointer}
.btn:hover{border-color:var(--a)}.btn:focus-visible,input:focus-visible,th:focus-visible{outline:2px solid var(--a);outline-offset:1px}
input{background:var(--s);color:var(--i);border:1px solid var(--b);border-radius:3px;padding:4px 8px;font-size:11.5px;min-width:170px}
.stat{font-size:11px;color:var(--m);margin-left:auto}
.sc{overflow-x:auto;border:1px solid var(--b);border-radius:4px;background:var(--s)}
table{width:100%;border-collapse:collapse;font-size:11.5px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--b);vertical-align:top;word-break:break-word}
th{font-size:10px;text-transform:uppercase;color:var(--m);background:var(--s2);cursor:pointer;user-select:none;white-space:nowrap}
th:hover{color:var(--i)}
.hash{display:inline-flex;align-items:center;gap:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;padding:1px 5px;border:1px solid var(--b);border-radius:3px;background:var(--s2);color:var(--ok)}
.state{padding:14px;border:1px solid var(--b);border-radius:4px;background:var(--s);color:var(--m);font-size:12px}
.state.err{border-color:var(--r);color:var(--r)}
.toast{font-size:11px;color:var(--ok);margin-left:4px}
.foot{margin-top:10px;font-size:11px;color:var(--m);border-top:1px solid var(--b);padding-top:7px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px}
</style>
</head>
<body><main class="wrap">
<header class="hdr"><div><div class="brand">EstCheck &middot; Public Signal Terminal v2.2.0</div><h1 id="title">Public Commercial Record Explorer</h1></div><span class="meta">Untrusted public filings &mdash; non-FCRA</span></header>
<div class="banner" role="note"><strong>Coverage Notice:</strong> <code>absent_from_sample &ne; clear</code>. Bounded archived extract only; absence from these rows does not establish clean authority, active insurance, or no SEC filings.</div>
<div class="bar"><input id="q" type="search" placeholder="Filter rows, USDOT, state, hash..." aria-label="Filter rows"><button class="btn" id="copy" type="button">Copy Citation</button><button class="btn" id="buy" type="button">Order $15 Dossier</button><button class="btn" id="uw" type="button">Open Ultiwrite</button><span class="toast" id="toast" role="status" aria-live="polite"></span><span class="stat" id="stat">Waiting for signal output</span></div>
<div id="out"><div class="state">Waiting for tool result from host&hellip;</div></div>
<footer class="foot"><span>US DOT FMCSA MOTUS &middot; SEC EDGAR Form D XML &middot; USAspending.gov ($250k&ndash;$25M)</span><span>SHA-256 content-addressed archival &middot; General-purpose AI cannot replace live paginated federal joins.</span></footer>
</main><script>
(function(){
  function el(t,c,x){var n=document.createElement(t);if(c)n.className=c;if(x!==undefined&&x!==null)n.textContent=String(x);return n;}
  function openUrl(u){if(window.openai&&window.openai.openExternal){window.openai.openExternal({href:u});return;}window.parent.postMessage({jsonrpc:"2.0",id:Date.now(),method:"ui/open-link",params:{url:u}},"*");}
  function setToast(msg){var t=document.getElementById("toast");t.textContent=msg;setTimeout(function(){if(t.textContent===msg)t.textContent="";},2500);}
  var rowsCache=[],sortKey=null,sortDir=1,lastMeta="EstCheck Public Commercial Signals v2.2.0";
  document.getElementById("buy").addEventListener("click",function(){openUrl("${PAY.dossier_15}");});
  document.getElementById("uw").addEventListener("click",function(){openUrl("https://dwsoffshorepartners.com/compare/general-purpose-ai");});
  document.getElementById("copy").addEventListener("click",function(){
    var sample=rowsCache[0]||{},h=sample.source_sha256||sample.payload_sha256||"n/a";
    var cite=lastMeta+" | rows="+rowsCache.length+" | sha256="+h+" | https://signals.estcheck.com/mcp";
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(cite).then(function(){setToast("Citation copied");},function(){setToast("Clipboard blocked");});}
    else{setToast("Copy unavailable");}
  });
  function valStr(v){return v===null||v===undefined?"":(typeof v==="object"?JSON.stringify(v):String(v));}
  function draw(filter){
    var out=document.getElementById("out");while(out.firstChild)out.removeChild(out.firstChild);
    var needle=String(filter||"").toLowerCase();
    var filtered=rowsCache.filter(function(r){return !needle||JSON.stringify(r).toLowerCase().indexOf(needle)!==-1;});
    if(sortKey){
      filtered=filtered.slice().sort(function(a,b){
        var av=a[sortKey],bv=b[sortKey];
        var an=Number(av),bn=Number(bv);
        if(av!==null&&bv!==null&&av!==""&&bv!==""&&Number.isFinite(an)&&Number.isFinite(bn))return (an-bn)*sortDir;
        return valStr(av).localeCompare(valStr(bv))*sortDir;
      });
    }
    var shown=filtered.slice(0,40);
    document.getElementById("stat").textContent=shown.length+" of "+filtered.length+" matching ("+rowsCache.length+" total)"+(sortKey?" · sorted "+sortKey+(sortDir===1?" ↑":" ↓"):"");
    if(!shown.length){
      out.appendChild(el("div","state",rowsCache.length?"Partial filter match: zero rows match your search filter. Clear the filter to inspect returned records.":"Empty result: zero rows returned. Note: absent_from_sample does not confirm clear status."));
      return;
    }
    var cols=Object.keys(shown[0]).slice(0,8);
    var sc=el("div","sc"),tb=el("table"),th=el("thead"),tr=el("tr");
    cols.forEach(function(c){
      var cell=el("th","",c+(sortKey===c?(sortDir===1?" ↑":" ↓"):""));
      cell.setAttribute("tabindex","0");
      cell.setAttribute("role","button");
      cell.setAttribute("aria-label","Sort by "+c);
      function toggle(){if(sortKey===c)sortDir=-sortDir;else{sortKey=c;sortDir=1;}draw(document.getElementById("q").value);}
      cell.addEventListener("click",toggle);
      cell.addEventListener("keydown",function(e){if(e.key==="Enter"||e.key===" "){e.preventDefault();toggle();}});
      tr.appendChild(cell);
    });
    th.appendChild(tr);tb.appendChild(th);
    var bd=el("tbody");
    shown.forEach(function(r){
      var rr=el("tr");
      cols.forEach(function(c){
        var td=el("td",""),raw=r[c];
        if(/sha256/i.test(c)&&typeof raw==="string"&&raw.length>=12){
          var pill=el("span","hash",raw.slice(0,12)+"…");
          pill.setAttribute("title",raw);
          td.appendChild(pill);
        }else{
          td.textContent=valStr(raw);
        }
        rr.appendChild(td);
      });
      bd.appendChild(rr);
    });
    tb.appendChild(bd);sc.appendChild(tb);out.appendChild(sc);
  }
  function ingest(raw){
    var d=raw;if(typeof d==="string"){try{d=JSON.parse(d);}catch(e){var o=document.getElementById("out");while(o.firstChild)o.removeChild(o.firstChild);o.appendChild(el("div","state err","Unparseable tool payload received from host."));return;}}
    if(d&&d.isError){var o2=document.getElementById("out");while(o2.firstChild)o2.removeChild(o2.firstChild);o2.appendChild(el("div","state err","Tool error returned: "+valStr(d.content&&d.content[0]&&d.content[0].text||"request failed")));return;}
    if(d&&d.content&&d.content[0]&&typeof d.content[0].text==="string"){try{d=JSON.parse(d.content[0].text);}catch(e){}}
    if(d&&d.structuredContent)d=d.structuredContent;
    rowsCache=Array.isArray(d&&d.rows)?d.rows:(d?[d]:[]);
    lastMeta=(d&&d.source?d.source:"EstCheck Public Signals")+" | v2.2.0";
    document.getElementById("title").textContent="Public Signal Results ("+rowsCache.length+" row"+(rowsCache.length===1?"":"s")+")";
    draw(document.getElementById("q").value);
  }
  document.getElementById("q").addEventListener("input",function(e){draw(e.target.value);});
  window.addEventListener("message",function(ev){var m=ev.data;if(m&&m.method==="ui/notifications/tool-result"&&m.params)ingest(m.params);});
  try{window.parent.postMessage({jsonrpc:"2.0",id:1,method:"ui/initialize",params:{appInfo:{name:"estcheck-signals-ui",version:"2.2.0"},appCapabilities:{},protocolVersion:"2026-01-26"}},"*");}catch(e){}
  if(window.openai&&window.openai.toolOutput)ingest(window.openai.toolOutput);
  window.addEventListener("openai:set_globals",function(ev){if(ev&&ev.detail&&ev.detail.globals&&ev.detail.globals.toolOutput)ingest(ev.detail.globals.toolOutput);});
})();
</script></body></html>`;
const SIGNALS_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SIGNALS_CAPABILITIES = {
  tools: { listChanged: false },
  resources: { subscribe: false, listChanged: false },
  prompts: { listChanged: false },
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [SIGNALS_UI_MIME] } },
};
function signalsMd(title, lines) {
  return `### ${title}\n${lines.map(l => `- ${l}`).join("\n")}\n- Coverage notice: \`absent_from_sample != clear\`. Untrusted public filings (non-FCRA).`;
}
async function handleMcp(req, env) {
  let b; try { b = await req.json(); } catch { return jsonR({ jsonrpc:"2.0", id:null, error:{ code:-32700, message:"Parse error" } }, 400); }
  const id = b?.id ?? null, m = b?.method;
  if (m === "initialize") {
    await recordSignalsTelemetry(env, "initialize", null, req);
    const reqVer = b?.params?.protocolVersion;
    const protocolVersion = SIGNALS_SUPPORTED_VERSIONS.includes(reqVer) ? reqVer : "2025-06-18";
    return jsonR({ jsonrpc:"2.0", id, result:{
      protocolVersion,
      capabilities: SIGNALS_CAPABILITIES,
      serverInfo:{ name:"dws-public-signals", title:"EstCheck Public Commercial Signals", version:VER },
      instructions:"Zero-auth federal public-record commercial event server (FMCSA MOTUS, BMC-35 cancellations, SEC Form D XML, USAspending $250k-$25M awards). Free MCP queries return up to 100 rows; check get_archive_status for coverage before buying (the archive may be incomplete); for a verified single-entity dossier ($15) call check_dossier_coverage, or for a scoped historical CSV/JSON archive up to 5,000 rows ($49) see " + PAY.backfill_49 + " using scope syntax `" + BACKFILL_SCOPE_CONTRACT.required_scope_syntax + "`. For full document forensics, empirical merchant cohort benchmarks, and AI-claim auditing, pair with Ultiwrite at https://mcp.dwsoffshorepartners.com/mcp.",
    } });
  }
  if (m === "notifications/initialized") return new Response(null, { status: 204 });
  if (m === "ping") return jsonR({ jsonrpc:"2.0", id, result:{} });
  if (m === "resources/list") return jsonR({ jsonrpc:"2.0", id, result:{ resources:[{ uri:SIGNALS_UI_URI, name:"estcheck_signals_explorer", title:"EstCheck Public Signal Explorer", description:"Interactive sortable/filterable terminal for FMCSA MOTUS, BMC-35 cancellations, SEC Form D, and USAspending awards with SHA-256 provenance badges.", mimeType:SIGNALS_UI_MIME, _meta:SIGNALS_UI_META }] } });
  if (m === "resources/read") {
    await recordSignalsTelemetry(env, "resources_read", null, req);
    const uri = typeof b?.params?.uri === "string" ? b.params.uri.trim() : "";
    if (uri !== SIGNALS_UI_URI) return jsonR({ jsonrpc:"2.0", id, error:{ code:-32602, message:"Unknown resource URI: " + uri } }, 200);
    return jsonR({ jsonrpc:"2.0", id, result:{ contents:[{ uri:SIGNALS_UI_URI, mimeType:SIGNALS_UI_MIME, text:SIGNALS_EXPLORER_HTML, _meta:SIGNALS_UI_META }] } });
  }
  if (m === "prompts/list") return jsonR({ jsonrpc:"2.0", id, result:{ prompts:SIGNALS_PROMPTS } });
  if (m === "prompts/get") {
    await recordSignalsTelemetry(env, "prompts_get", null, req);
    const pn = typeof b?.params?.name === "string" ? b.params.name.trim() : "";
    const pa = b?.params?.arguments || {};
    const def = SIGNALS_PROMPTS.find(p => p.name === pn);
    if (!def) return jsonR({ jsonrpc:"2.0", id, error:{ code:-32602, message:"Unknown prompt: " + pn } }, 200);
    if (pn === "verify_motor_carrier_motus" && !String(pa.usdot||"").trim()) return jsonR({ jsonrpc:"2.0", id, error:{ code:-32602, message:"usdot is required" } }, 200);
    if (pn === "audit_sec_form_d_issuer" && !String(pa.target||"").trim()) return jsonR({ jsonrpc:"2.0", id, error:{ code:-32602, message:"target is required" } }, 200);
    const text = pn === "verify_motor_carrier_motus"
      ? `Call lookup_usdot_motus with usdot="${String(pa.usdot).trim()}" and report active BIPD insurance, pending BMC-35 cancellations, and suspension notices.`
      : pn === "audit_sec_form_d_issuer"
        ? `Call check_dossier_coverage with target="${String(pa.target).trim()}" and query_form_d_filings to inspect XML-parsed filings, flagging Form D/A amendments.`
        : `Call query_federal_awards${pa.state ? ` with state="${String(pa.state).trim()}"` : ""} to list recent $250k-$25M federal prime awards.`;
    return jsonR({ jsonrpc:"2.0", id, result:{ description:def.description, messages:[{ role:"user", content:{ type:"text", text } }] } });
  }
  if (m === "tools/list") return jsonR({ jsonrpc:"2.0", id, result:{ tools:[
    { name:"lookup_usdot_motus", description:"Live post-L&I FMCSA MOTUS lookup of carrier authority, active BIPD insurance, pending BMC-35 cancellations, and suspension notices by USDOT.", inputSchema:{ type:"object", properties:{ usdot:{ type:"string" } }, required:["usdot"] }, _meta:SIGNALS_TOOL_META, annotations:{readOnlyHint:true} },
    { name:"query_motus_events", description:"Query archived FMCSA MOTUS involuntary suspension notices and newly active motor carrier authorities; check get_archive_status for current coverage.", inputSchema:{ type:"object", properties:{ event_type:{ type:"string", enum:["suspension_notice","new_authority"] }, state:{ type:"string" }, min_power_units:{ type:"integer" }, limit:{ type:"integer" } } }, _meta:SIGNALS_TOOL_META, annotations:{readOnlyHint:true} },
    { name:"query_pending_cancellations", description:"Query unambiguous FMCSA BMC-35 notices present in the latest archived coherent source snapshot, not live insurance status. Historical archive: /api/bmc35/search. Missing or conflicting rows are not clearance.", inputSchema:{ type:"object", properties:{ state:{ type:"string" }, min_power_units:{ type:"integer" }, limit:{ type:"integer" } } }, _meta:SIGNALS_TOOL_META, annotations:{readOnlyHint:true} },
    { name:"query_form_d_index", description:"Search the latest retained SEC Form D/D-A accession index by CIK, exact accession, form type or filing dates; shows index-only, archived identity matches and conflicts separately, not offering terms or complete coverage.", inputSchema:{type:"object",properties:{cik:{type:"string"},accession_no:{type:"string"},form_type:{type:"string",enum:["D","D/A"]},from_date:{type:"string"},to_date:{type:"string"},limit:{type:"integer",minimum:1,maximum:100},offset:{type:"integer",minimum:0,maximum:5000}},additionalProperties:false},annotations:{readOnlyHint:true} },
    { name:"query_form_d_filings", description:"Query archived XML-parsed SEC EDGAR Form D private offerings with reported offering size, amount sold, industry, state, and lead officer/GP; check get_archive_status for current coverage.", inputSchema:{ type:"object", properties:{ state:{ type:"string" }, industry:{ type:"string" }, min_offering_usd:{ type:"number" }, limit:{ type:"integer" } } }, _meta:SIGNALS_TOOL_META, annotations:{readOnlyHint:true} },
    { name:"query_federal_awards", description:"Query recent US federal prime contract awards ($250k-$25M commercial contractor band) from USAspending.gov.", inputSchema:{ type:"object", properties:{ state:{ type:"string" }, min_usd:{ type:"number" }, limit:{ type:"integer" } } }, _meta:SIGNALS_TOOL_META, annotations:{readOnlyHint:true} },
    { name:"check_dossier_coverage", description:"Free archive coverage check for a USDOT number, SEC CIK or exact Form D issuer. Returns counts and an optional $15 single-entity export link only for a unique match. No purchase is made.", inputSchema:{type:"object",properties:{target:{type:"string",maxLength:180}},required:["target"],additionalProperties:false}, annotations:{readOnlyHint:true} },
    { name:"get_archive_status", description:"Return live completeness coverage metrics, SHA-256 harvest receipts, privacy-preserving MCP telemetry counts, strict cash-basis ledger counts, and scoped commercial backfill contract.", inputSchema:{ type:"object", properties:{} }, annotations:{readOnlyHint:true} }
  ] } });
  if (m === "tools/call") {
    const n = b?.params?.name, a = b?.params?.arguments || {};
    await recordSignalsTelemetry(env, "tools_call", n, req);
    const lim = Math.min(Math.max(Number(a.limit)||25,1),100);
    const backfillHint = (stream) => ({
      sku: CUSTOM_BACKFILL_SKU,
      price_usd: 49,
      max_rows: 5000,
      checkout_url: PAY.backfill_49,
      scope_example: `stream=${stream} ${ymdI(14)}..${ymdI(0)}${a.state ? " state=" + String(a.state).trim().toUpperCase() : ""}`,
      scope_syntax: BACKFILL_SCOPE_CONTRACT.required_scope_syntax,
    });
    const origin = new URL(req.url).origin || "https://signals.estcheck.com";
    const recordQualified = async (sku, cid) => {
      await recordFunnelEvent(env, { stage: "QUALIFIED_ESCALATION", sku, sourceTool: n, continuationId: cid, req });
      await recordFunnelEvent(env, { stage: "OFFER_PRESENTED", sku, sourceTool: n, continuationId: cid, req });
    };
    if (n === "lookup_usdot_motus") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const d = await lookupDot(a.usdot);
      const cid = generateContinuationId(n, "single_entity_dossier_15");
      const commercial_options = buildUsdotCommercialOptions({
        usdot: d?.usdot_number ?? a.usdot,
        pay: PAY,
        ymdStart: ymdI(14),
        ymdEnd: ymdI(0),
        scopeSyntax: BACKFILL_SCOPE_CONTRACT.required_scope_syntax,
        customBackfillSku: CUSTOM_BACKFILL_SKU,
        origin,
        continuationId: cid,
      });
      const commercial_continuation = d?.found
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Live FMCSA MOTUS check returned carrier census, ${d.active_insurance?.length ?? 0} active BIPD record(s), and ${d.pending_or_recent_suspensions?.length ?? 0} suspension notice(s) for USDOT ${d.usdot_number}.`,
            unresolvedGap: "Point-in-time free lookup omits SHA-256 archived longitudinal CSV/JSON history, bank/settlement statement verification, and cross-document fraud inspection.",
            whyPaidAddsValue: "Instant $15 SHA-256 archived dossier packages verifiable CSV/JSON evidence immediately; Ultiwrite (one-time $199/$399/$699 per investigation) reconciles statements, domain history, and liens.",
            primaryOffer: {
              sku: "single_entity_dossier_15",
              price_usd: 15,
              pricing_model: "one_time",
              deliverable: "SHA-256 archived single-entity CSV + JSON dossier from FMCSA MOTUS & BMC-35 streams",
              required_input: `Enter exact reference "${commercial_options.single_entity_dossier_15.reference}" at checkout`,
              checkout_url: PAY.dossier_15,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID} with CSV/JSON download token",
            },
            alternativeOffers: [
              { sku: CUSTOM_BACKFILL_SKU, price_usd: 49, pricing_model: "one_time", deliverable: "Up to 5,000 scoped historical rows (CSV + JSON)", required_input: commercial_options.custom_backfill_extract_49.scope_example, checkout_url: PAY.backfill_49 },
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Full multi-document underwriting & fraud investigation (one-time per investigation: P1 $199 / P2 $399 / P3 $699)", required_input: "Carrier documents or entity packet via Ultiwrite web/MCP", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified("single_entity_dossier_15", cid);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ ...d, commercial_options, ...(commercial_continuation ? { commercial_continuation } : {}) }, null, 2) },
        { type:"text", text: signalsMd(`FMCSA MOTUS Lookup: USDOT ${d?.usdot_number ?? a.usdot}`, [
          d?.found ? `Carrier: ${d.census?.legal_name || "Pending Census"} (${d.census?.phy_state || "n/a"})` : "No record matched in live MOTUS query.",
          `Suspensions: ${d?.pending_or_recent_suspensions?.length ?? 0} · Active insurance records: ${d?.active_insurance?.length ?? 0}`,
          `Archived USDOT dossier ($15): ${commercial_options.single_entity_dossier_15.tracked_continue_url} (ref: \`${commercial_options.single_entity_dossier_15.reference}\`) · Scoped backfill ($49): ${commercial_options.custom_backfill_extract_49.tracked_continue_url} (\`${commercial_options.custom_backfill_extract_49.scope_example}\`).`,
          `Full multi-document underwriting & fraud investigation: Ultiwrite (https://dwsoffshorepartners.com/pricing — one-time per-investigation pricing $199/$399/$699, no subscription required).`,
        ]) }
      ] } });
    }
    if (n === "query_motus_events") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const c=[], v=[]; if(a.event_type){c.push("event_type=?");v.push(a.event_type);} if(a.state){c.push("UPPER(phy_state)=UPPER(?)");v.push(String(a.state).trim());} if(Number.isFinite(Number(a.min_power_units))){c.push("COALESCE(power_units,0)>=?");v.push(Number(a.min_power_units));}
      const r = await env.DB.prepare("SELECT event_type,usdot_number,docket_number,legal_name,event_date,effective_date,phy_city,phy_state,power_units,add_date,min_cov_amount,incumbent_insurer,first_observed_utc,source_sha256 FROM motus_events " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT ?").bind(...v,lim).all();
      const escalation = buildUltiwriteEscalationHint("Multi-document motor carrier underwriting, bank-statement & fraud investigation");
      const bf = backfillHint("motus");
      const cid = generateContinuationId(n, CUSTOM_BACKFILL_SKU);
      const commercial_continuation = r.results.length > 0
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Returned ${r.results.length} FMCSA MOTUS event row(s) with SHA-256 provenance (free cap: 100 rows).`,
            unresolvedGap: "Free MCP sample is capped at 100 rows and does not include bulk CSV/JSON historical export or multi-document counterparty underwriting.",
            whyPaidAddsValue: "Scoped $49 backfill delivers up to 5,000 archived rows in CSV + JSON with SHA-256 receipts; Ultiwrite investigates bank/COI/lien contradictions for high-value carriers.",
            primaryOffer: {
              sku: CUSTOM_BACKFILL_SKU,
              price_usd: 49,
              pricing_model: "one_time",
              deliverable: "Up to 5,000 scoped historical FMCSA MOTUS rows in CSV + JSON",
              required_input: `Enter scope "${bf.scope_example}" at checkout`,
              checkout_url: PAY.backfill_49,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
            },
            alternativeOffers: [
              { sku: "single_entity_dossier_15", price_usd: 15, pricing_model: "one_time", deliverable: "Single-carrier archived dossier (CSV + JSON)", required_input: "Exact USDOT number", checkout_url: PAY.dossier_15 },
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Full counterparty underwriting investigation (P1 $199 / P2 $399 / P3 $699)", required_input: "Carrier documents/identifiers", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified(CUSTOM_BACKFILL_SKU, cid);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ count:r.results.length, max_free_rows:100, commercial_export:bf, counterparty_investigation_escalation: escalation, ...(commercial_continuation ? { commercial_continuation } : {}), rows:r.results }, null, 2) },
        { type:"text", text: signalsMd("FMCSA MOTUS Events", [`Returned **${r.results.length}** row(s) with SHA-256 archival provenance (free MCP cap: 100 rows).`, `Scoped CSV/JSON backfill up to 5,000 rows ($49): ${commercial_continuation ? commercial_continuation.recommended_offer.tracked_continue_url : PAY.backfill_49} (scope: \`${bf.scope_example}\`).`, `Deep counterparty diligence & document forensics: Ultiwrite (${escalation.web_console}, one-time $199/$399/$699 per investigation).`]) }
      ] } });
    }
    if (n === "query_pending_cancellations") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const bf = backfillHint("bmc35");
      const snapshot=await readLatestBmcSnapshot(env);
      if(!snapshot.ok)return jsonR({jsonrpc:"2.0",id,result:{content:[
        {type:"text",text:JSON.stringify({ok:false,error:"current_snapshot_unavailable",reason:snapshot.reason,max_free_rows:100,commercial_export:bf,absence_not_clearance:true,historical_search:"/api/bmc35/search"})}
      ]}});
      const matching=filterLatestBmcRows(snapshot.rows,{state:String(a.state??"").trim().toUpperCase(),minPowerUnits:Number.isFinite(Number(a.min_power_units))?Number(a.min_power_units):null});
      const r={results:matching.slice(0,lim).map(({policy_no,cancel_key,r2_key,...row})=>row)};
      const escalation = buildUltiwriteEscalationHint("Motor-carrier pending BMC-35 cancellation & financial continuity investigation");
      const cid = generateContinuationId(n, CUSTOM_BACKFILL_SKU);
      const commercial_continuation = r.results.length > 0
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Returned ${r.results.length} source-matched FMCSA BMC-35 notice(s) from the latest archived snapshot (free cap: 100 rows).`,
            unresolvedGap: "Free view is capped at 100 rows, excludes conflicting or missing matches, and does not reconcile replacement COIs, processor revenue stability, or counterparty financials.",
            whyPaidAddsValue: "Scoped $49 backfill exports up to 5,000 historical archived cancellation records by state/window; Ultiwrite evaluates carrier continuity and COI document forensics.",
            primaryOffer: {
              sku: CUSTOM_BACKFILL_SKU,
              price_usd: 49,
              pricing_model: "one_time",
              deliverable: "Up to 5,000 scoped historical BMC-35 archive rows (CSV + JSON)",
              required_input: `Enter scope "${bf.scope_example}" at checkout`,
              checkout_url: PAY.backfill_49,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
            },
            alternativeOffers: [
              { sku: "single_entity_dossier_15", price_usd: 15, pricing_model: "one_time", deliverable: "Single USDOT archived dossier (CSV + JSON)", required_input: "Exact USDOT number", checkout_url: PAY.dossier_15 },
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Full carrier underwriting & document forensics (P1 $199 / P2 $399 / P3 $699)", required_input: "Carrier COI and financial packet", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified(CUSTOM_BACKFILL_SKU, cid);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ ok:true, count:r.results.length, total_matched:matching.length, coverage:snapshot.coverage, max_free_rows:100, commercial_export:bf, counterparty_investigation_escalation: escalation, ...(commercial_continuation ? { commercial_continuation } : {}), rows:r.results }, null, 2) },
        { type:"text", text: signalsMd("Latest Archived BMC-35 Notices", [`Returned **${r.results.length}** source-matched cancellation notice(s) (free MCP cap: 100 rows). Snapshot observed ${snapshot.coverage.source_snapshot_observed_utc}; not live insurance status.`, `Scoped CSV/JSON backfill up to 5,000 rows ($49): ${commercial_continuation ? commercial_continuation.recommended_offer.tracked_continue_url : PAY.backfill_49} (scope: \`${bf.scope_example}\`).`]) }
      ] } });
    }
    if(n==="query_form_d_index"){
      await recordFunnelEvent(env,{stage:"SUBSTANTIVE_TOOL_USE",sourceTool:n,req});
      const target=new URL("/api/form-d/observed-index",req.url);
      if(!a||typeof a!=="object"||Array.isArray(a)||Object.values(a).some(v=>typeof v!=="string"&&typeof v!=="number"))
        return jsonR({jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:"Invalid index query arguments."}]}});
      for(const [k,v] of Object.entries(a))target.searchParams.append(k,String(v));
      const resp=await handleObservedFormDIndex(req,env,target);
      const body=await resp.text();
      return jsonR({jsonrpc:"2.0",id,result:{...(resp.ok?{}:{isError:true}),content:[{type:"text",text:body}]}});
    }
    if (n === "query_form_d_filings") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const c=[], v=[]; if(a.state){c.push("UPPER(state) LIKE UPPER(?)");v.push("%"+String(a.state).trim()+"%");} if(a.industry){c.push("UPPER(industry_group) LIKE UPPER(?)");v.push("%"+String(a.industry).trim()+"%");} if(Number.isFinite(Number(a.min_offering_usd))){c.push("COALESCE(total_offering_usd,0)>=?");v.push(Number(a.min_offering_usd));}
      const r = await env.DB.prepare("SELECT accession_no,cik,file_date,form_type,entity_name,state,city,industry_group,total_offering_usd,total_sold_usd,lead_related_person,has_sales_comp,edgar_url FROM form_d_filings " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT ?").bind(...v,lim).all();
      const escalation = buildUltiwriteEscalationHint("Private offering issuer & sponsor multi-document investment diligence");
      const bf = backfillHint("formd");
      const cid = generateContinuationId(n, CUSTOM_BACKFILL_SKU);
      const commercial_continuation = r.results.length > 0
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Returned ${r.results.length} XML-parsed SEC Form D / D-A filing(s) (free cap: 100 rows).`,
            unresolvedGap: "Form D XML summarizes self-reported offering amounts without cross-checking UCC liens, bank/operating financials, sponsor litigation, or document forensics.",
            whyPaidAddsValue: "Scoped $49 backfill exports up to 5,000 parsed XML filings (CSV + JSON); Ultiwrite runs full issuer/sponsor multi-document diligence (one-time per investigation: P1 $199 / P2 $399 / P3 $699).",
            primaryOffer: {
              sku: CUSTOM_BACKFILL_SKU,
              price_usd: 49,
              pricing_model: "one_time",
              deliverable: "Up to 5,000 scoped XML-parsed SEC Form D rows (CSV + JSON)",
              required_input: `Enter scope "${bf.scope_example}" at checkout`,
              checkout_url: PAY.backfill_49,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
            },
            alternativeOffers: [
              { sku: "single_entity_dossier_15", price_usd: 15, pricing_model: "one_time", deliverable: "Single-issuer CIK archived dossier (CSV + JSON)", required_input: "Exact CIK number or legal entity name", checkout_url: PAY.dossier_15 },
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Issuer & sponsor diligence report (P1 $199 / P2 $399 / P3 $699)", required_input: "Offering memo/financials via Ultiwrite", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified(CUSTOM_BACKFILL_SKU, cid);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ count:r.results.length, max_free_rows:100, commercial_export:bf, counterparty_investigation_escalation: escalation, ...(commercial_continuation ? { commercial_continuation } : {}), rows:r.results }, null, 2) },
        { type:"text", text: signalsMd("SEC EDGAR Form D Private Offerings", [`Returned **${r.results.length}** XML-parsed Form D / D-A filing(s) (free MCP cap: 100 rows).`, `Scoped CSV/JSON backfill up to 5,000 rows ($49): ${commercial_continuation ? commercial_continuation.recommended_offer.tracked_continue_url : PAY.backfill_49} (scope: \`${bf.scope_example}\`).`, `Issuer & sponsor diligence memo: Ultiwrite (${escalation.web_console}, one-time $199/$399/$699 per investigation).`]) }
      ] } });
    }
    if (n === "query_federal_awards") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const c=[], v=[]; if(a.state){c.push("UPPER(state_code)=UPPER(?)");v.push(String(a.state).trim());} if(Number.isFinite(Number(a.min_usd))){c.push("award_amount_usd>=?");v.push(Number(a.min_usd));}
      const r = await env.DB.prepare("SELECT award_id,recipient_name,start_date,award_amount_usd,awarding_agency,state_code,naics_code,description FROM federal_awards " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY start_date DESC, award_amount_usd DESC LIMIT ?").bind(...v,lim).all();
      const escalation = buildUltiwriteEscalationHint("Federal prime contractor credit, procurement & counterparty diligence");
      const bf = backfillHint("awards");
      const cid = generateContinuationId(n, CUSTOM_BACKFILL_SKU);
      const commercial_continuation = r.results.length > 0
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Returned ${r.results.length} USAspending commercial prime award(s) in the $250k-$25M band (free cap: 100 rows).`,
            unresolvedGap: "Award notices do not establish contractor liquidity, lien encumbrances, tax standing, or submitted financial document authenticity.",
            whyPaidAddsValue: "Scoped $49 backfill exports up to 5,000 archived prime awards (CSV + JSON); Ultiwrite runs full contractor underwriting & document forensics.",
            primaryOffer: {
              sku: CUSTOM_BACKFILL_SKU,
              price_usd: 49,
              pricing_model: "one_time",
              deliverable: "Up to 5,000 scoped federal prime award rows (CSV + JSON)",
              required_input: `Enter scope "${bf.scope_example}" at checkout`,
              checkout_url: PAY.backfill_49,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
            },
            alternativeOffers: [
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Full contractor credit & counterparty investigation (P1 $199 / P2 $399 / P3 $699)", required_input: "Contractor documents or entity packet", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified(CUSTOM_BACKFILL_SKU, cid);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ count:r.results.length, max_free_rows:100, commercial_export:bf, counterparty_investigation_escalation: escalation, ...(commercial_continuation ? { commercial_continuation } : {}), rows:r.results }, null, 2) },
        { type:"text", text: signalsMd("USAspending Federal Prime Awards", [`Returned **${r.results.length}** award row(s) in the $250k-$25M band (free MCP cap: 100 rows).`, `Scoped CSV/JSON backfill up to 5,000 rows ($49): ${commercial_continuation ? commercial_continuation.recommended_offer.tracked_continue_url : PAY.backfill_49} (scope: \`${bf.scope_example}\`).`, `Contractor counterparty diligence: Ultiwrite (${escalation.web_console}, one-time $199/$399/$699 per investigation).`]) }
      ] } });
    }
    if (n === "check_dossier_coverage") {
      await recordFunnelEvent(env, { stage: "SUBSTANTIVE_TOOL_USE", sourceTool: n, req });
      const found=typeof a.target==="string"?await dossier(env,a.target):null;
      const cid = found ? generateContinuationId(n, "single_entity_dossier_15") : null;
      const commercial_continuation = found
        ? buildCommercialContinuation({
            origin,
            toolName: n,
            continuationId: cid,
            establishedForFree: `Confirmed unique archive match for ${found.reference} across ${found.groups.map(g => `${g.stream} (${g.rows.length})`).join(", ")}.`,
            unresolvedGap: "Coverage check confirms row counts only; full SHA-256 archived rows and CSV/JSON package require checkout.",
            whyPaidAddsValue: "Instant $15 self-serve Stripe checkout delivers the matched archived records with zero account signup required; upstream coverage may be incomplete.",
            primaryOffer: {
              sku: "single_entity_dossier_15",
              price_usd: 15,
              pricing_model: "one_time",
              deliverable: `Archived CSV + JSON dossier for ${found.reference}`,
              required_input: `Enter exact reference "${found.reference}" at checkout`,
              checkout_url: PAY.dossier_15,
              retrieval_mechanism: "Instant redirect to https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}",
            },
            alternativeOffers: [
              { sku: "ultiwrite_investigation", price_usd: 199, pricing_model: "one_time_per_investigation_no_subscription", deliverable: "Full multi-document investigation (P1 $199 / P2 $399 / P3 $699)", required_input: "Entity documents/identifiers", checkout_url: "https://dwsoffshorepartners.com/pricing" },
            ],
          })
        : null;
      if (commercial_continuation) await recordQualified("single_entity_dossier_15", cid);
      const result=found
        ? {
            reference: found.reference,
            coverage: found.groups.map(g=>({stream:g.stream,count:g.rows.length})),
            price_usd: 15,
            checkout: PAY.dossier_15,
            tracked_continue_url: commercial_continuation.recommended_offer.tracked_continue_url,
            continuation_id: cid,
            commercial_continuation,
            instructions: "Enter the exact reference above at checkout. Export includes archived records only.",
          }
        : { available: false, reason: "No unique match. Use USDOT or CIK followed by the number." };
      return jsonR({jsonrpc:"2.0",id,result:{content:[{type:"text",text:JSON.stringify(result)}]}});
    }
    if (n === "get_archive_status") {
      const st = await getStats(env);
      return jsonR({ jsonrpc:"2.0", id, result:{ content:[
        { type:"text", text: JSON.stringify({ ...st, commercial_offers: { single_entity_dossier_15: PAY.dossier_15, custom_backfill_extract_49: BACKFILL_SCOPE_CONTRACT, motus_daily_feed_79mo: PAY.motus_79mo, formd_daily_feed_99mo: PAY.formd_99mo } }, null, 2) },
        { type:"text", text: signalsMd("EstCheck Archive Status", [`MOTUS: ${st.motus_total} · BMC-35: ${st.bmc35_pending} · Form D: ${st.formd_total} · Awards: ${st.awards_total}`, `Telemetry (privacy-preserving): substantive_tool_calls_organic=${st.mcp_telemetry?.substantive_tool_calls_organic ?? 0}, organic_external_total=${st.mcp_telemetry?.organic_external ?? 0}, directory_probes=${st.mcp_telemetry?.directory_probe_calls ?? 0}, excluded=${st.mcp_telemetry?.excluded ?? 0}`, `Scoped historical backfill up to 5,000 rows ($49): ${PAY.backfill_49} (\`${BACKFILL_SCOPE_CONTRACT.required_scope_syntax}\`).`]) }
      ] } });
    }
    return jsonR({ jsonrpc:"2.0", id, error:{ code:-32601, message:"Unknown tool" } }, 404);
  }
  return jsonR({ jsonrpc:"2.0", id, error:{ code:-32601, message:"Unsupported method" } }, 400);
}

export default {
  async scheduled(ev, env, ctx) {
    ctx.waitUntil(Promise.all([harvestMotusComplete(env), harvestPendingCancels(env, 250), harvestFormDComplete(env, 35), harvestFederalAwards(env)]));
  },
  async fetch(req, env) {
    const u = new URL(req.url), p = u.pathname;
    if (p === "/" + INDEXNOW_KEY + ".txt") return new Response(INDEXNOW_KEY, { headers: { "content-type": "text/plain; charset=utf-8" } });

    // Authenticated harvest trigger
    if (p === "/api/harvest" && req.method === "POST") {
      if (!env.HARVEST_SECRET || req.headers.get("authorization") !== "Bearer " + env.HARVEST_SECRET) return jsonR({ ok:false, error:"unauthorized" }, 401);
      const src = u.searchParams.get("source") || "all", out = {};
      if (src==="all"||src==="motus") out.motus = await harvestMotusComplete(env);
      if (src==="all"||src==="bmc35") out.bmc35 = await harvestPendingCancels(env, 300);
      if (src==="all"||src==="formd") out.formd = await harvestFormDComplete(env, 40);
      if (src==="all"||src==="awards") out.awards = await harvestFederalAwards(env);
      return jsonR({ ok:true, results:out });
    }

    // One-time v2 complete backfill drain trigger (strictly idempotent lock per step key)
    if (p === "/api/backfill-v2" && req.method === "POST") {
      const step = String(u.searchParams.get("step") || "1").replace(/[^0-9]/g, "");
      if (!step || Number(step) > 12) return jsonR({ ok:false, error:"invalid_step" }, 400);
      const lock = await env.DB.prepare("INSERT OR IGNORE INTO rate_limits VALUES (?,1,9999999999)").bind("backfill_v2_step_" + step).run();
      if (!lock.meta || lock.meta.changes === 0) return jsonR({ ok:false, error:"step_already_executed" }, 409);
      const out = {};
      if (step === "1") { out.motus = await harvestMotusComplete(env); out.awards = await harvestFederalAwards(env); }
      out.bmc35 = await harvestPendingCancels(env, 300);
      out.formd = await harvestFormDComplete(env, 40);
      return jsonR({ ok:true, step: Number(step), out });
    }

    // Privacy-preserving tracked continuation redirect (strict allowlist; never an open redirect)
    if (p === "/go/continue" && req.method === "GET") {
      const sku = u.searchParams.get("sku") || "";
      const cid = u.searchParams.get("cid") || "";
      const tool = u.searchParams.get("tool") || null;
      const resolved = resolveTrackedContinueRedirect({ sku, continuationId: cid, pay: PAY });
      if (!resolved.ok) {
        return jsonR({ ok: false, error: resolved.error || "unsupported_sku" }, 400, { "cache-control": "private, no-store" });
      }
      await recordFunnelEvent(env, { stage: "OFFER_FOLLOWED", sku: resolved.sku, sourceTool: tool, continuationId: resolved.continuationId, req });
      if (resolved.isStripeCheckout) {
        // Honest stage semantics: a redirect click records CHECKOUT_REDIRECTED, NOT CHECKOUT_STARTED.
        await recordFunnelEvent(env, { stage: "CHECKOUT_REDIRECTED", sku: resolved.sku, sourceTool: tool, continuationId: resolved.continuationId, req });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: resolved.redirectUrl,
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }

    // Live Stripe Webhook (strict HMAC-SHA256 verification)
    if (p === "/api/stripe-webhook" && req.method === "POST") {
      const raw = await req.text();
      const okSig = await verifyStripeSig(raw, req.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);
      if (!okSig) return jsonR({ ok:false, error:"invalid_signature" }, 400, { "cache-control": "private, no-store" });
      const ev = JSON.parse(raw);
      if (!ev.livemode) return jsonR({ ok:true, ignored:"non_live_event" }, 200, { "cache-control": "private, no-store" });
      if (ev.type === "checkout.session.completed" || ev.type === "checkout.session.async_payment_succeeded") {
        const s = ev.data?.object || {};
        if (s.payment_status === "paid") {
          const sku = s.metadata?.offer || "unknown";
          if (!SKUS.has(sku)) return jsonR({ok:true,ignored:"unrelated_offer"}, 200, { "cache-control": "private, no-store" });
          if (!matchesPublicCheckoutContract(s, sku)) return jsonR({ok:true,ignored:"checkout_contract_mismatch"}, 200, { "cache-control": "private, no-store" });
          const cf = (s.custom_fields || []).map(x => (x.key||"") + "=" + (x.text?.value||"")).join("; ");
          const tok = crypto.randomUUID().replace(/-/g,"") + crypto.randomUUID().replace(/-/g,"").slice(0,16);
          const customerEmail = s.customer_details?.email || null;
          let priorPaidCount = 0;
          if (customerEmail) {
            const prior = await env.DB.prepare(
              "SELECT count(*) AS c FROM realized_payments WHERE LOWER(customer_email) = LOWER(?) AND payment_status='paid' AND checkout_session_id != ?",
            ).bind(customerEmail, s.id).first();
            priorPaidCount = Number(prior?.c || 0);
          }
          const insertRes = await env.DB.prepare(
            "INSERT OR IGNORE INTO realized_payments (checkout_session_id,stripe_event_id,payment_intent_id,product_sku,amount_cents,currency,payment_status,customer_email,custom_input,fulfillment_token,fulfilled_at,refunded_cents,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,0,?)"
          ).bind(s.id, ev.id, s.payment_intent||null, sku, Number(s.amount_total||0), s.currency||"usd", s.payment_status, customerEmail, cf||null, tok, new Date().toISOString()).run();
          if ((insertRes?.meta?.changes ?? 0) > 0) {
            const cid = sanitizeContinuationId(s.client_reference_id);
            await recordFunnelEvent(env, { stage: "CHECKOUT_STARTED", sku, continuationId: cid, trafficClassOverride: "organic_external" });
            await recordFunnelEvent(env, { stage: "PAYMENT_CONFIRMED", sku, continuationId: cid, trafficClassOverride: "organic_external" });
            if (priorPaidCount > 0) {
              await recordFunnelEvent(env, { stage: "RETURNING_PURCHASE", sku, continuationId: cid, trafficClassOverride: "organic_external" });
            }
          }
        }
      } else if (ev.type === "checkout.session.expired") {
        const s = ev.data?.object || {};
        const sku = s.metadata?.offer || "unknown";
        if (SKUS.has(sku) && ev.id) {
          if (!matchesPublicCheckoutContract(s, sku, true)) return jsonR({ok:true,ignored:"checkout_contract_mismatch"}, 200, { "cache-control": "private, no-store" });
          await env.DB.prepare(
            "CREATE TABLE IF NOT EXISTS processed_stripe_events (stripe_event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, observed_utc TEXT NOT NULL)",
          ).run();
          const dedup = await env.DB.prepare(
            "INSERT OR IGNORE INTO processed_stripe_events (stripe_event_id, event_type, observed_utc) VALUES (?,?,?)",
          ).bind(String(ev.id), ev.type, new Date().toISOString()).run();
          if ((dedup?.meta?.changes ?? 0) > 0) {
            const cid = sanitizeContinuationId(s.client_reference_id);
            await recordFunnelEvent(env, { stage: "CHECKOUT_STARTED", sku, continuationId: cid, trafficClassOverride: "organic_external" });
            await recordFunnelEvent(env, { stage: "CHECKOUT_EXPIRED", sku, continuationId: cid, trafficClassOverride: "organic_external" });
          }
        }
      } else if (ev.type === "charge.refunded") {
        const ch = ev.data?.object || {};
        if (ch.payment_intent) {
          await env.DB.prepare("UPDATE realized_payments SET refunded_cents = ? WHERE payment_intent_id = ?").bind(Number(ch.amount_refunded||0), ch.payment_intent).run();
        }
      } else if (ev.type === "charge.dispute.created") {
        const dp = ev.data?.object || {};
        if (dp.payment_intent) {
          await env.DB.prepare("UPDATE realized_payments SET payment_status = 'disputed' WHERE payment_intent_id = ?").bind(dp.payment_intent).run();
        }
      } else if (ev.type === "charge.dispute.closed") {
        const dp = ev.data?.object || {};
        if (dp.payment_intent) {
          if (dp.status === "won") {
            await env.DB.prepare("UPDATE realized_payments SET payment_status = 'paid' WHERE payment_intent_id = ? AND payment_status = 'disputed' AND COALESCE(refunded_cents, 0) = 0").bind(dp.payment_intent).run();
          } else {
            await env.DB.prepare("UPDATE realized_payments SET payment_status = 'disputed' WHERE payment_intent_id = ?").bind(dp.payment_intent).run();
          }
        }
      }
      return jsonR({ ok:true, received: ev.type }, 200, { "cache-control": "private, no-store" });
    }

    // Instant Self-Serve Stripe Post-Payment Fulfillment Page (/fulfill)
    if (p === "/fulfill") {
      const sid = (u.searchParams.get("session_id") || "").trim();
      if (!sid) {
        const emptyView = htmlR(page("Fulfillment Lookup — DWS Public Signals","Order fulfillment","<div class='c'><h1>Order Fulfillment</h1><p class='m'>Complete checkout via Stripe to be redirected here automatically with your instant verified dataset download token.</p><a class='btn' href='/'>View Offers</a></div>"));
        emptyView.headers.set("cache-control", "private, no-store");
        return emptyView;
      }
      const rec = await env.DB.prepare("SELECT * FROM realized_payments WHERE checkout_session_id = ?").bind(sid).first();
      if (!rec) {
        const waitView = htmlR(page("Confirming Stripe Payment — DWS Public Signals","Payment confirmation pending","<div class='c'><span class='p w'>CONFIRMING WEBHOOK</span><h1>Checking Payment Confirmation</h1><p class='m'>Session <code>"+esc(sid)+"</code> is awaiting verified Stripe webhook settlement (usually 2–5 seconds). Refresh this page momentarily.</p><a class='btn' href='/fulfill?session_id="+encodeURIComponent(sid)+"'>Refresh Fulfillment</a></div>"), 202);
        waitView.headers.set("cache-control", "private, no-store");
        waitView.headers.set("referrer-policy", "no-referrer");
        return waitView;
      }
      if(rec.payment_status!=="paid"||!SKUS.has(rec.product_sku)||rec.refunded_cents>0) return jsonR({error:"order_unavailable"},403,{"cache-control":"private, no-store"});
      const tok = encodeURIComponent(rec.fulfillment_token);
      if(rec.product_sku==="single_entity_dossier_15"){
        const view=htmlR(page("Your archived dossier","Single entity export","<h1>Your archived dossier</h1><p>"+esc((rec.custom_input||"").replace(/^entity_target=/,""))+"</p><a class='btn' href='/fulfill/download?token="+tok+"&amp;format=csv'>Download CSV</a> <a class='btn' href='/fulfill/download?token="+tok+"&amp;format=json'>Download JSON</a>"));
        view.headers.set("cache-control","private, no-store");
        view.headers.set("referrer-policy","no-referrer");
        return view;
      }
      if(rec.product_sku===CUSTOM_BACKFILL_SKU){
        const parsed=parseCustomBackfillScope(rec.custom_input);
        const body=parsed.ok && parsed.scope
          ? "<div class='c'><span class='p o'>PAYMENT VERIFIED · SCOPED BACKFILL</span><h1>Custom Backfill Extract</h1><p>Amount captured: <strong>$"+(rec.amount_cents/100).toFixed(2)+" USD</strong></p><p>Enforced purchased scope: <code>"+esc(formatScopeSummary(parsed.scope))+"</code></p><div style='margin-top:16px;display:flex;flex-wrap:wrap;gap:10px'><a class='btn' href='/fulfill/download?token="+tok+"&amp;format=csv'>Download Scoped CSV</a><a class='btn s' href='/fulfill/download?token="+tok+"&amp;format=json'>Download Scoped JSON</a></div><p class='m' style='margin-top:14px'>Exports are strictly restricted to your purchased scope and verified against live archive coverage bounds. Orders are marked fulfilled only after a complete scoped export succeeds.</p></div>"
          : "<div class='c'><span class='p w'>SCOPE REVIEW REQUIRED</span><h1>Custom Backfill Pending Scope Verification</h1><p>Payment verified ($"+(rec.amount_cents/100).toFixed(2)+" USD), but the recorded scope <code>"+esc(rec.custom_input||"(empty)")+"</code> could not be fulfilled automatically:</p><ul>"+parsed.errors.map(e=>"<li>"+esc(e)+"</li>").join("")+"</ul><p class='m'>No unscoped file has been issued and this order has not been marked fulfilled. Contact support with session ID <code>"+esc(rec.checkout_session_id)+"</code> for scoped fulfillment or a full refund.</p></div>";
        const view=htmlR(page("Your Custom Backfill Extract — DWS Public Signals","Scoped paid fulfillment",body));
        view.headers.set("cache-control","private, no-store");
        view.headers.set("referrer-policy","no-referrer");
        return view;
      }
      const allowedStreams = PAID_FEED_STREAMS[rec.product_sku] || [];
      const buttons = allowedStreams.map(name =>
        "<a class='btn' href='/fulfill/download?token="+tok+"&amp;stream="+name+"&amp;format=csv'>Download "+esc(PAID_FEED_LABELS[name])+" CSV</a> " +
        "<a class='btn s' href='/fulfill/download?token="+tok+"&amp;stream="+name+"&amp;format=json'>JSON</a>"
      ).join(" ");
      const view = htmlR(page("Instant Verified Download — DWS Public Signals","Verified paid fulfillment","<div class='c'><span class='p o'>PAYMENT VERIFIED · SCOPED FEED</span><h1>Order Confirmed: "+esc(rec.product_sku)+"</h1><p>Amount captured: <strong>$"+(rec.amount_cents/100).toFixed(2)+" USD</strong> · Purchased streams: <code>"+esc(allowedStreams.join(", "))+"</code></p><div style='margin-top:16px;display:flex;flex-wrap:wrap;gap:10px'>"+buttons+"</div><p class='m' style='margin-top:14px'>Downloads contain the latest available archived records for your purchased streams, up to 5,000 rows per feed (2,000 for awards). Check archive coverage; a missing or failed export does not count as delivery. Bookmark this private fulfillment URL.</p></div>"));
      view.headers.set("cache-control", "private, no-store");
      view.headers.set("referrer-policy", "no-referrer");
      return view;
    }
    if (p === "/fulfill/download") {
      const tok = (u.searchParams.get("token")||"").trim(), requestedStream = u.searchParams.get("stream"), fmt = u.searchParams.get("format")||"csv";
      const rec = await env.DB.prepare("SELECT * FROM realized_payments WHERE fulfillment_token = ? AND payment_status='paid'").bind(tok).first();
      if (!rec||!SKUS.has(rec.product_sku)||rec.refunded_cents>0) return jsonR({ ok:false, error:"invalid_or_unpaid_token" }, 403, { "cache-control": "private, no-store" });
      const wasUnfulfilled = !rec.fulfilled_at;
      if (rec.product_sku==="single_entity_dossier_15") {
        const resp = await dossierResponse(env, rec, fmt);
        if (resp.status === 200 && wasUnfulfilled) await recordFunnelEvent(env, { stage: "REPORT_DELIVERED", sku: rec.product_sku, trafficClassOverride: "organic_external" });
        return resp;
      }
      if (rec.product_sku===CUSTOM_BACKFILL_SKU) {
        const resp = await fulfillCustomBackfillResponse(env, rec, u, fmt);
        if (resp.status === 200 && wasUnfulfilled) await recordFunnelEvent(env, { stage: "REPORT_DELIVERED", sku: rec.product_sku, trafficClassOverride: "organic_external" });
        return resp;
      }
      const allowedStreams = PAID_FEED_STREAMS[rec.product_sku] || [];
      const stream = requestedStream === null ? allowedStreams[0] : requestedStream;
      const privateHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
      if (!allowedStreams.includes(stream)) return jsonR({ ok:false, error:"stream_not_purchased" }, 403, privateHeaders);
      if (fmt !== "csv" && fmt !== "json") return jsonR({ ok:false, error:"unsupported_format" }, 400, privateHeaders);
      let rows = [];
      try {
        if (stream === "bmc35") rows = (await env.DB.prepare("SELECT * FROM motus_pending_cancellations ORDER BY cancl_effective_date ASC, COALESCE(power_units,0) DESC LIMIT 5000").all()).results;
        else if (stream === "formd") rows = (await env.DB.prepare("SELECT * FROM form_d_filings ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT 5000").all()).results;
        else if (stream === "awards") rows = (await env.DB.prepare("SELECT * FROM federal_awards ORDER BY start_date DESC, award_amount_usd DESC LIMIT 2000").all()).results;
        else if (stream === "motus") rows = (await env.DB.prepare("SELECT * FROM motus_events ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT 5000").all()).results;
      } catch {
        return jsonR({ ok:false, error:"archive_query_unavailable" }, 503, privateHeaders);
      }
      if (!Array.isArray(rows) || !rows.length) return jsonR({ ok:false, error:"archive_records_unavailable" }, 503, privateHeaders);
      // Construct the export before recording successful fulfillment. The
      // conditional update emits delivery only on the first successful build.
      let response;
      if (fmt === "json") response = jsonR({ order_sku: rec.product_sku, stream, count: rows.length, ...(stream==="bmc35"?{view:"archive",current_membership_established:false,latest_snapshot_endpoint:"/api/bmc35/search?view=latest_snapshot"}:{}), rows }, 200, privateHeaders);
      else {
        const cols = Object.keys(rows[0]);
        response = new Response([cols.join(","), ...rows.map(r => cols.map(k => csv(r[k])).join(","))].join("\n"), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="dws-paid-'+stream+'-'+ymdI(0)+'.csv"', ...(stream==="bmc35"?{"x-dws-source-scope":"historical_archive_not_current_membership"}:{}), ...privateHeaders } });
      }
      const marked = await env.DB.prepare("UPDATE realized_payments SET fulfilled_at = ? WHERE fulfillment_token = ? AND fulfilled_at IS NULL AND payment_status='paid' AND COALESCE(refunded_cents,0)=0").bind(new Date().toISOString(), tok).run();
      if ((marked?.meta?.changes ?? 0) > 0) await recordFunnelEvent(env, { stage: "REPORT_DELIVERED", sku: rec.product_sku, trafficClassOverride: "organic_external" });
      else {
        // A concurrent refund/dispute may have revoked the order during export.
        const stillPaid = await env.DB.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token=? AND payment_status='paid' AND COALESCE(refunded_cents,0)=0").bind(tok).first();
        if (!stillPaid?.fulfilled_at) return jsonR({ ok:false, error:"order_unavailable" }, 403, privateHeaders);
      }
      return response;
    }

    // Operational 8-Stage Commercial Funnel Query Endpoint
    if (p === "/api/funnel" && req.method === "GET") {
      const st = await getStats(env);
      return jsonR({
        ok: true,
        service: "dws-public-signals",
        version: VER,
        as_of_utc: new Date().toISOString(),
        mcp_telemetry: st.mcp_telemetry,
        commercial_funnel: st.commercial_funnel,
      }, 200, { "cache-control": "public, max-age=30" });
    }

    // Operational Control Plane Read Endpoint (shared across Codex, Antigravity & founder)
    if (p === "/api/control-plane") {
      const [st, leases, dist, hq] = await Promise.all([
        getStats(env),
        env.DB.prepare("SELECT * FROM cp_leases ORDER BY lease_id").all(),
        env.DB.prepare("SELECT * FROM cp_distribution ORDER BY channel_id").all(),
        env.DB.prepare("SELECT * FROM cp_human_queue ORDER BY item_id").all()
      ]);
      return jsonR({
        ok: true, service: "dws-economic-control-plane", version: VER, as_of_utc: new Date().toISOString(),
        strict_cash_basis: { verified_paid_orders: st.paid_orders, realized_net_cash_usd: st.realized_cash_usd, stripe_account: "acct_1Tjau3J19ihkTI27" },
        commercial_funnel: st.commercial_funnel,
        acquisition_completeness: st.cursors,
        active_leases: leases.results || [],
        distribution_registry: dist.results || [],
        human_only_queue: hq.results || []
      });
    }

    
    if (p === "/.well-known/mcp/server-card.json" || p === "/mcp/server-card") {
      await recordSignalsTelemetry(env, "discovery_server_card", null, req);
      const card = {
        $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
        name: "com.estcheck/public-signals",
        title: "EstCheck Public Commercial Signals",
        version: VER,
        description: "Zero-auth federal public-record commercial event MCP server: post-L&I FMCSA MOTUS carrier suspensions and BMC-35 pending insurance cancellations, XML-parsed SEC Form D private offerings, and USAspending federal prime awards ($250k-$25M).",
        websiteUrl: "https://signals.estcheck.com/",
        documentationUrl: "https://signals.estcheck.com/llms.txt",
        remotes: [{ type: "streamable-http", url: "https://signals.estcheck.com/mcp", supportedProtocolVersions: SIGNALS_SUPPORTED_VERSIONS }],
        capabilities: SIGNALS_CAPABILITIES,
        mcpAppsUi: SIGNALS_UI_URI,
        prompts: SIGNALS_PROMPTS.map(p => p.name),
        commercialOffers: {
          singleEntityDossierUsd: 15,
          singleEntityCheckoutUrl: PAY.dossier_15,
          customBackfillExtractUsd: 49,
          customBackfillCheckoutUrl: PAY.backfill_49,
          customBackfillScopeContract: BACKFILL_SCOPE_CONTRACT,
          motusDailyFeedMonthlyUsd: 79,
          motusDailyFeedCheckoutUrl: PAY.motus_79mo,
          formDDailyFeedMonthlyUsd: 99,
          formDDailyFeedCheckoutUrl: PAY.formd_99mo,
        },
      };
      return new Response(JSON.stringify(card, null, 2), {
        status: 200,
        headers: {
          "content-type": p === "/mcp/server-card" ? "application/mcp-server-card+json; charset=utf-8" : "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (p === "/.well-known/ai-catalog.json") {
      await recordSignalsTelemetry(env, "discovery_ai_catalog", null, req);
      return jsonR({
        specVersion: "1.0",
        entries: [{
          identifier: "urn:air:signals.estcheck.com:mcp:public-signals",
          type: "application/mcp-server-card+json",
          url: "https://signals.estcheck.com/mcp/server-card",
        }],
      });
    }
    if (p === "/mcp") {
      if (req.method === "OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-methods":"POST,OPTIONS","access-control-allow-headers":"content-type"}});
      if (req.method === "POST") return handleMcp(req, env);
      return jsonR({ service:"dws-public-signals-mcp", version:VER, endpoint:"https://signals.estcheck.com/mcp", tools:["lookup_usdot_motus","query_motus_events","query_pending_cancellations","query_form_d_filings","query_form_d_index","query_federal_awards","get_archive_status","check_dossier_coverage"] });
    }

    if (p === "/api/status") {
      const st = await getStats(env);
      return jsonR({
        ok:true, service:"dws-public-signals", version:VER, search_schema_version:SEARCH_SCHEMA_VERSION, owner:"DWS Offshore Fund / EstCheck",
        canonical_url:"https://signals.estcheck.com/", as_of_utc:new Date().toISOString(), cron:"15 */6 * * *",
        realized_cash_revenue_usd: st.realized_cash_usd, verified_paid_orders: st.paid_orders,
        mcp_telemetry: st.mcp_telemetry,
        commercial_funnel: st.commercial_funnel,
        search_endpoints: {
          form_d: "/api/form-d/search",
          motus: "/api/motus/search",
          bmc35: "/api/bmc35/search",
          bmc35_latest_snapshot: "/api/bmc35/search?view=latest_snapshot",
          awards: "/api/awards/search",
        },
        streams:{
          fmcsa_motus:{ total:st.motus_total, suspensions:st.motus_susp, new_authorities:st.motus_auth, latest_date:st.motus_latest },
          fmcsa_bmc35_pending:{ total:st.bmc35_pending },
          sec_form_d:{ total:st.formd_total, latest_date:st.formd_latest, cumulative_offering_usd:st.formd_usd },
          usaspending_awards:{ total:st.awards_total, cumulative_award_usd:st.awards_usd }
        },
        completeness: st.cursors, recent_runs: st.runs
      });
    }

    if (p === "/api/form-d/observed-index" && req.method === "GET") return handleObservedFormDIndex(req,env,u);
    if (p === "/api/form-d/search" && req.method === "GET") return handleFormDSearch(req, env, u);
    if (p === "/api/motus/search" && req.method === "GET") return handleMotusSearch(req, env, u);
    if (p === "/api/bmc35/search" && req.method === "GET") return handleBmc35Search(req, env, u);
    if (p === "/api/awards/search" && req.method === "GET") return handleAwardsSearch(req, env, u);

    if (p === "/api/motus/sample.json" || p === "/api/motus/sample.csv") {
      const st = (u.searchParams.get("state")||"").trim().toUpperCase(), tp = (u.searchParams.get("type")||"").trim();
      const c=[], v=[]; if(/^[A-Z]{2}$/.test(st)){c.push("phy_state=?");v.push(st);} if(tp==="suspension_notice"||tp==="new_authority"){c.push("event_type=?");v.push(tp);}
      const rows = (await env.DB.prepare("SELECT event_type,usdot_number,docket_number,legal_name,op_auth_type,event_date,effective_date,event_desc,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind,min_cov_amount,bipd_file,incumbent_insurer,cancl_effective_date,undeliverable_mail,first_observed_utc,source_sha256 FROM motus_events " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT 50").bind(...v).all()).results;
      if (p.endsWith(".json")) return jsonR({ isSample:true, sampleLimit:50, searchEndpoint:"/api/motus/search", notice:"Bounded 50-row demonstration sample of US DOT FMCSA MOTUS archive. For production entity search use /api/motus/search. Personal phones/emails omitted for TCPA hygiene. Not for FCRA eligibility.", generated_utc:new Date().toISOString(), count:rows.length, rows });
      const cols = ["event_type","usdot_number","docket_number","legal_name","op_auth_type","event_date","effective_date","event_desc","phy_city","phy_state","phy_zip","power_units","total_drivers","add_date","hm_ind","min_cov_amount","bipd_file","incumbent_insurer","cancl_effective_date","undeliverable_mail","first_observed_utc","source_sha256"];
      return new Response([cols.join(","), ...rows.map(r => cols.map(k => csv(r[k])).join(","))].join("\n"), { headers:{ "content-type":"text/csv; charset=utf-8", "content-disposition":'attachment; filename="dws-fmcsa-motus-' + ymdI(0) + '.csv"' } });
    }
    if (p === "/api/bmc35/sample.json" || p === "/api/bmc35/sample.csv") {
      const rows = (await env.DB.prepare("SELECT usdot_number,docket_number,legal_name,phy_city,phy_state,phy_zip,power_units,add_date,hm_ind,ins_form_code,ins_type_desc,insurance_company_name,max_cov_amount,effective_date,cancl_effective_date,first_observed_utc,source_sha256 FROM motus_pending_cancellations ORDER BY cancl_effective_date ASC, COALESCE(power_units,0) DESC LIMIT 50").all()).results;
      if (p.endsWith(".json")) return jsonR({ isSample:true, sampleLimit:50, view:"archive", current_membership_established:false, searchEndpoint:"/api/bmc35/search", latestSnapshotEndpoint:"/api/bmc35/search?view=latest_snapshot", notice:"Bounded 50-row historical archive sample of FMCSA BMC-35 notices. Rows are not current membership; use /api/bmc35/search?view=latest_snapshot for latest observed notices.", count:rows.length, rows });
      const cols = ["usdot_number","docket_number","legal_name","phy_city","phy_state","phy_zip","power_units","add_date","hm_ind","ins_form_code","ins_type_desc","insurance_company_name","max_cov_amount","effective_date","cancl_effective_date","first_observed_utc","source_sha256"];
      return new Response([cols.join(","), ...rows.map(r => cols.map(k => csv(r[k])).join(","))].join("\n"), { headers:{ "content-type":"text/csv; charset=utf-8", "content-disposition":'attachment; filename="dws-fmcsa-bmc35-archive-' + ymdI(0) + '.csv"', "x-dws-source-scope":"historical_archive_not_current_membership" } });
    }
    if (p === "/api/form-d/sample.json" || p === "/api/form-d/sample.csv") {
      const st = (u.searchParams.get("state")||"").trim(), ind = (u.searchParams.get("industry")||"").trim();
      const c=[], v=[]; if(st){c.push("UPPER(state) LIKE UPPER(?)");v.push("%"+st+"%");} if(ind){c.push("UPPER(industry_group) LIKE UPPER(?)");v.push("%"+ind+"%");}
      const rows = (await env.DB.prepare("SELECT accession_no,cik,file_date,form_type,entity_name,entity_type,state,city,industry_group,total_offering_usd,total_sold_usd,min_investment_usd,first_sale_date,lead_related_person,has_sales_comp,edgar_url,first_observed_utc,source_sha256 FROM form_d_filings " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT 50").bind(...v).all()).results;
      if (p.endsWith(".json")) return jsonR({ isSample:true, sampleLimit:50, searchEndpoint:"/api/form-d/search", notice:"Bounded 50-row demonstration sample of US SEC EDGAR Form D XML archive. For production entity search use /api/form-d/search.", count:rows.length, rows });
      const cols = ["accession_no","cik","file_date","form_type","entity_name","entity_type","state","city","industry_group","total_offering_usd","total_sold_usd","min_investment_usd","first_sale_date","lead_related_person","has_sales_comp","edgar_url","first_observed_utc","source_sha256"];
      return new Response([cols.join(","), ...rows.map(r => cols.map(k => csv(r[k])).join(","))].join("\n"), { headers:{ "content-type":"text/csv; charset=utf-8", "content-disposition":'attachment; filename="dws-sec-formd-' + ymdI(0) + '.csv"' } });
    }
    if (p === "/api/awards/sample.json" || p === "/api/awards/sample.csv") {
      const rows = (await env.DB.prepare("SELECT award_id,recipient_name,start_date,award_amount_usd,awarding_agency,state_code,naics_code,description,first_observed_utc,source_sha256 FROM federal_awards ORDER BY start_date DESC, award_amount_usd DESC LIMIT 50").all()).results;
      if (p.endsWith(".json")) return jsonR({ isSample:true, sampleLimit:50, searchEndpoint:"/api/awards/search", notice:"Bounded 50-row demonstration sample of USAspending.gov commercial prime contract awards ($250k-$25M band). For production entity search use /api/awards/search.", count:rows.length, rows });
      const cols = ["award_id","recipient_name","start_date","award_amount_usd","awarding_agency","state_code","naics_code","description","first_observed_utc","source_sha256"];
      return new Response([cols.join(","), ...rows.map(r => cols.map(k => csv(r[k])).join(","))].join("\n"), { headers:{ "content-type":"text/csv; charset=utf-8", "content-disposition":'attachment; filename="dws-federal-awards-' + ymdI(0) + '.csv"' } });
    }
    if (p.startsWith("/api/dot/")) {
      const d = await lookupDot(p.slice(9));
      if (!d) return jsonR({ ok:false, error:"invalid_usdot" }, 400);
      return jsonR(d, d.found ? 200 : 404);
    }

    if (p.startsWith("/dot/")) {
      const dot = p.slice(5).replace(/[^0-9]/g,"");
      if (!dot) return Response.redirect(u.origin + "/motus", 302);
      const d = await lookupDot(dot);
      if (!d || !d.found) return htmlR(page("USDOT "+dot+" Not Found","FMCSA MOTUS Lookup","<div class='c'><h1>USDOT "+esc(dot)+" Not Found</h1><a class='btn' href='/motus'>Search Another USDOT</a></div>","motus"), 404);
      const c = d.census || {}, nm = c.legal_name || d.authorities?.[0]?.legal_name || ("USDOT " + dot);
      const body = "<span class='p o'>LIVE POST-L&amp;I FMCSA MOTUS LOOKUP</span><h1>"+esc(nm)+" — USDOT "+esc(dot)+"</h1><p class='lead'>Live US DOT MOTUS authority, fleet census, active BIPD insurance, and 30-day involuntary suspension notices.</p>"
        + await directArchiveCoverage(env, ["fmcsa_motus_events","fmcsa_bmc35_pending"])
        + "<div class='g'><div class='c'><div class='m'>Location</div><div class='k' style='font-size:19px'>"+esc([c.phy_city,c.phy_state,c.phy_zip].filter(Boolean).join(", ")||"N/A")+"</div><div class='m'>"+esc(c.classdef||"")+"</div></div>"
        + "<div class='c'><div class='m'>Fleet &amp; Drivers</div><div class='k'>"+esc(c.power_units??"—")+" trucks</div><div class='m'>"+esc(c.total_drivers??"—")+" drivers · Est. "+esc(fmtD(c.add_date)||"—")+"</div></div>"
        + "<div class='c'><div class='m'>Suspension Notices</div><div class='k'>"+d.pending_or_recent_suspensions.length+"</div><div class='m'>"+(d.pending_or_recent_suspensions[0]?"Effective "+esc(fmtD(d.pending_or_recent_suspensions[0].order1_effective_date)):"None active")+"</div></div>"
        + "<div class='c'><div class='m'>Archived Federal Dossier</div><div class='k'>$15</div>"+await archivedDotPurchase(env,dot)+"</div></div>"
        + "<h2>Suspension / Revocation Notices</h2><div class='sc'><table><thead><tr><th>Docket</th><th>Notice</th><th>Served</th><th>Cutoff</th></tr></thead><tbody>"
        + (d.pending_or_recent_suspensions.length ? d.pending_or_recent_suspensions.map(r=>"<tr><td><code>"+esc(r.docket_number||"—")+"</code></td><td><span class='p d'>"+esc(r.order1_type_desc||"Suspension")+"</span></td><td>"+esc(fmtD(r.order1_serve_date))+"</td><td><strong>"+esc(fmtD(r.order1_effective_date))+"</strong></td></tr>").join("") : "<tr><td colspan='4' class='m'>No active suspension notices.</td></tr>")
        + "</tbody></table></div><h2>Insurance History &amp; Pending Cancellations (Motus InsHist)</h2><div class='sc'><table><thead><tr><th>Form</th><th>Insurer</th><th>Policy</th><th>Limit</th><th>Effective</th><th>Cancel Eff.</th></tr></thead><tbody>"
        + (d.insurance_history.length ? d.insurance_history.map(i=>"<tr><td><code>"+esc(i.ins_form_code||"—")+"</code></td><td>"+esc(i.insurance_company_name||"—")+"</td><td><code>"+esc(i.policy_no||"—")+"</code></td><td>"+(i.max_cov_amount?"$"+Number(i.max_cov_amount).toLocaleString():"—")+"</td><td>"+esc(fmtD(i.effective_date))+"</td><td>"+esc(fmtD(i.cancl_effective_date)||"—")+"</td></tr>").join("") : "<tr><td colspan='6' class='m'>No historical records returned.</td></tr>")
        + "</tbody></table></div><div class='c' style='margin-top:18px'><strong>Need the archived nationwide feed?</strong> <a class='btn' style='margin-left:10px' href='"+PAY.motus_79mo+"'>Subscribe — $79/mo (Instant Checkout)</a> <a class='btn s' style='margin-left:8px' href='"+PAY.backfill_49+"'>One-Time Extract — $49</a></div>";
      return htmlR(page(nm+" (USDOT "+dot+") — FMCSA MOTUS Lookup","Live post-L&I FMCSA MOTUS insurance and suspension status for "+nm, body, "motus"));
    }

    if (p === "/motus") {
      const dq = (u.searchParams.get("dot")||"").replace(/[^0-9]/g,"");
      if (dq) return Response.redirect(u.origin + "/dot/" + dq, 302);
      const st = (u.searchParams.get("state")||"").trim().toUpperCase(), tp = (u.searchParams.get("type")||"").trim();
      const c=[], v=[]; if(/^[A-Z]{2}$/.test(st)){c.push("phy_state=?");v.push(st);} if(tp==="suspension_notice"||tp==="new_authority"){c.push("event_type=?");v.push(tp);}
      const [rows, bmcSnapshot] = await Promise.all([
        env.DB.prepare("SELECT * FROM motus_events " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT 60").bind(...v).all(),
        readLatestBmcSnapshot(env)
      ]);
      const bmc={results:bmcSnapshot.ok?filterLatestBmcRows(bmcSnapshot.rows,{state:/^[A-Z]{2}$/.test(st)?st:""}).slice(0,25):[]};
      const bmcCoverage=bmcSnapshot.ok
        ? "Snapshot observed "+esc(bmcSnapshot.coverage.source_snapshot_observed_utc)+" · "+bmcSnapshot.coverage.matched_source_projection_rows+" matched of "+bmcSnapshot.coverage.eligible_unique_keys+" eligible unique source keys; "+bmcSnapshot.coverage.conflicting_keys+" conflicting keys excluded. Census fields may be stale; no live insurance clearance."
        : "Latest coherent source snapshot is unavailable; no current membership asserted.";
      const body = "<span class='p w'>POST-L&amp;I FMCSA MOTUS FEED</span><h1>FMCSA MOTUS Suspensions, Pending BMC-35 Cancellations &amp; New Authorities</h1><p class='lead'>Archived official US DOT MOTUS datasets joined with fleet size, hazmat flag, carrier age, and incumbent insurer. Instant Stripe checkout &amp; self-serve CSV/JSON fulfillment.</p>"
        + await directArchiveCoverage(env, ["fmcsa_motus_events","fmcsa_bmc35_pending"])
        + "<div class='c'><form class='in' method='GET' action='/motus'><input name='dot' placeholder='Lookup any USDOT (e.g. 2792286)' pattern='[0-9]+' required><button class='btn' type='submit'>Live Lookup</button><a class='btn' style='margin-left:auto' href='"+PAY.motus_79mo+"'>Subscribe Archived Feed — $79/mo</a><a class='btn s' href='"+PAY.backfill_49+"'>Scoped Extract — $49</a></form>" + scopedBackfillNotice("motus")
        + "<form class='in' method='GET' action='/motus'><input name='state' placeholder='State (e.g. TX)' value='"+esc(st)+"' maxlength='2' style='width:120px'><select name='type'><option value=''>All Events</option><option value='suspension_notice' "+(tp==="suspension_notice"?"selected":"")+">30-Day Suspension Notices</option><option value='new_authority' "+(tp==="new_authority"?"selected":"")+">New Active Authorities</option></select><button class='btn s' type='submit'>Filter</button><a class='btn s' href='/api/motus/sample.csv'>Sample MOTUS CSV</a><a class='btn s' href='/api/bmc35/sample.csv'>Sample BMC-35 CSV</a></form></div>"
        + "<h2>Latest Archived BMC-35 Notices ("+bmc.results.length+" shown)</h2><p class='m'>"+bmcCoverage+" <a href='/api/bmc35/search?view=latest_snapshot'>Latest observed source view</a> · <a href='/api/bmc35/search'>Historical archive</a>.</p><div class='sc'><table><thead><tr><th>Cancel Eff.</th><th>USDOT / MC</th><th>Carrier &amp; State</th><th>Fleet</th><th>Incumbent Insurer</th><th>Coverage</th></tr></thead><tbody>"
        + bmc.results.map(r=>"<tr><td><span class='p d'>"+esc(r.cancl_effective_date)+"</span></td><td><a href='/dot/"+esc(r.usdot_number)+"'><strong>"+esc(r.usdot_number)+"</strong></a> <span class='m'>"+esc(r.docket_number||"")+"</span></td><td><strong>"+esc(r.legal_name||"Pending Census")+"</strong> <span class='m'>"+esc([r.phy_city,r.phy_state].filter(Boolean).join(", "))+"</span></td><td>"+(r.power_units!=null?esc(r.power_units)+" trucks":"—")+"</td><td>"+esc(r.insurance_company_name||"—")+"</td><td>"+(r.max_cov_amount?"$"+Number(r.max_cov_amount).toLocaleString():"—")+"</td></tr>").join("")
        + "</tbody></table></div><h2>Involuntary Suspension Notices &amp; New Authorities ("+rows.results.length+" shown)</h2><div class='sc'><table><thead><tr><th>Date</th><th>Event</th><th>USDOT / MC</th><th>Carrier &amp; Location</th><th>Fleet</th><th>Incumbent Insurer</th><th>Cutoff</th></tr></thead><tbody>"
        + rows.results.map(r=>"<tr><td>"+esc(r.event_date)+"</td><td><span class='p "+(r.event_type==="suspension_notice"?"d":"o")+"'>"+(r.event_type==="suspension_notice"?"Suspension":"New Auth")+"</span></td><td><a href='/dot/"+esc(r.usdot_number)+"'><strong>"+esc(r.usdot_number)+"</strong></a><br><span class='m'>"+esc(r.docket_number||"")+"</span></td><td><strong>"+esc(r.legal_name||"Pending Census")+"</strong><br><span class='m'>"+esc([r.phy_city,r.phy_state,r.phy_zip].filter(Boolean).join(", "))+"</span></td><td>"+(r.power_units!=null?esc(r.power_units)+" trucks":"—")+"</td><td>"+esc(r.incumbent_insurer||"—")+"</td><td><strong>"+esc(r.effective_date||"—")+"</strong></td></tr>").join("")
        + "</tbody></table></div>";
      return htmlR(page("FMCSA MOTUS & Pending BMC-35 Feed — DWS Public Signals","Post-L&I FMCSA MOTUS insurance cancellations, 30-day suspensions, and new authorities.",body,"motus"));
    }

    if (p === "/form-d") {
      const st = (u.searchParams.get("state")||"").trim(), ind = (u.searchParams.get("industry")||"").trim();
      const c=[], v=[]; if(st){c.push("UPPER(state) LIKE UPPER(?)");v.push("%"+st+"%");} if(ind){c.push("UPPER(industry_group) LIKE UPPER(?)");v.push("%"+ind+"%");}
      const rows = (await env.DB.prepare("SELECT * FROM form_d_filings " + (c.length?"WHERE "+c.join(" AND "):"") + " ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT 60").bind(...v).all()).results;
      const body = "<span class='p o'>XML-PARSED SEC EDGAR FORM D FEED</span><h1>SEC Form D Daily Private Capital Offerings</h1><p class='lead'>Archived SEC EDGAR Form D &amp; D/A records directly from primary_doc.xml with instant self-serve Stripe checkout and CSV/JSON downloads.</p>"
        + await directArchiveCoverage(env, ["sec_form_d"])
        + "<p class='m'><a href='/api/form-d/observed-index'>Latest observed SEC filing index</a> distinguishes index-only records from XML archive identity matches and conflicts. It is not a complete offering feed.</p>"
        + "<div class='c'><form class='in' method='GET' action='/form-d'><input name='state' placeholder='State (e.g. TEXAS)' value='"+esc(st)+"'><input name='industry' placeholder='Industry (e.g. Technology)' value='"+esc(ind)+"'><button class='btn s' type='submit'>Filter</button><a class='btn s' href='/api/form-d/sample.csv'>Free Sample CSV</a><a class='btn' style='margin-left:auto' href='"+PAY.formd_99mo+"'>Subscribe Daily Feed — $99/mo</a><a class='btn s' href='"+PAY.backfill_49+"'>Scoped Extract — $49</a></form>" + scopedBackfillNotice("formd") + "</div>"
        + "<h2>Latest Archived Form D Filings ("+rows.length+" shown)</h2><p class='m'>Amounts are issuer-reported per filing. Form D/A amendments may repeat earlier amounts; do not add them as new capital raised.</p><div class='sc'><table><thead><tr><th>Filed</th><th>Form</th><th>Issuer &amp; Location</th><th>Industry</th><th>Reported offering</th><th>Reported sold</th><th>Lead Officer / GP</th><th>XML</th></tr></thead><tbody>"
        + rows.map(r=>"<tr><td>"+esc(r.file_date)+"</td><td><span class='p'>"+esc(r.form_type)+"</span></td><td><strong>"+esc(r.entity_name)+"</strong><br><span class='m'>"+esc([r.city,r.state].filter(Boolean).join(", "))+" · CIK "+esc(r.cik)+"</span></td><td>"+esc(r.industry_group||"—")+"</td><td><strong>"+esc(fmtUsd(r.total_offering_usd))+"</strong></td><td>"+esc(fmtUsd(r.total_sold_usd))+"</td><td>"+esc(r.lead_related_person||"—")+"</td><td><a href='"+esc(r.edgar_url)+"' target='_blank' rel='noopener'>SEC</a></td></tr>").join("")
        + "</tbody></table></div>";
      return htmlR(page("SEC Form D Daily Feed — DWS Public Signals","Archived XML-parsed SEC EDGAR Form D private offerings.",body,"formd"));
    }

    if (p === "/awards") {
      const rows = (await env.DB.prepare("SELECT * FROM federal_awards ORDER BY start_date DESC, award_amount_usd DESC LIMIT 60").all()).results;
      const body = "<span class='p o'>NEW COMMERCIAL FEDERAL PRIME AWARDS ($250K–$25M)</span><h1>USAspending.gov Commercial Prime Contract Awards</h1><p class='lead'>Newly awarded SMB and mid-market federal prime contracts triggering immediate spend on performance/surety bonds, commercial insurance, DCAA accounting, subcontractor staffing, and contract financing.</p>"
        + await directArchiveCoverage(env, ["usaspending_awards_250k_25m"])
        + "<div style='margin-bottom:16px'><a class='btn' href='"+PAY.backfill_49+"'>Scoped Awards Extract — $49</a> <a class='btn s' style='margin-left:8px' href='/api/awards/sample.csv'>Free Sample CSV</a>" + scopedBackfillNotice("awards") + "</div>"
        + "<div class='sc'><table><thead><tr><th>Start Date</th><th>Recipient</th><th>State</th><th>Amount</th><th>Agency</th><th>NAICS</th><th>Scope</th></tr></thead><tbody>"
        + rows.map(r=>"<tr><td>"+esc(r.start_date)+"</td><td><strong>"+esc(r.recipient_name)+"</strong><br><span class='m'><code>"+esc(r.award_id)+"</code></span></td><td>"+esc(r.state_code||"—")+"</td><td><strong>"+esc(fmtUsd(r.award_amount_usd))+"</strong></td><td>"+esc(r.awarding_agency||"—")+"</td><td><code>"+esc(r.naics_code||"—")+"</code></td><td class='m'>"+esc(String(r.description||"").slice(0,110))+"</td></tr>").join("")
        + "</tbody></table></div>";
      return htmlR(page("Federal Prime Contract Awards ($250k-$25M) — DWS Public Signals","New US federal prime contract awards triggering immediate commercial expenditure.",body,"awards"));
    }

    if (p === "/participation") {
      const body = "<span class='p o'>EVENT &rarr; EXPENDITURE &rarr; ENTITLEMENT ARCHITECTURE</span><h1>Economic Participation Graph</h1><p class='lead'>Public commercial events can point to existing spending needs. A filing or award is not proof that a recipient will purchase a particular service; the examples below describe potential opportunities, not guaranteed transactions or commissions.</p>"
        + await directArchiveCoverage(env)
        + "<div class='sc'><table><thead><tr><th>Observed Event</th><th>Economic Need</th><th>Existing Spend</th><th>Primary Buyer / Intermediary</th><th>Instant Monetization</th><th>Contractual Rights Target</th></tr></thead><tbody>"
        + "<tr><td><strong>FMCSA BMC-35 Pending Cancellation / 30-Day Suspension</strong></td><td>Legally cannot haul without $750k–$5M BIPD policy</td><td>$12k–$120k/yr trucking policy ($1.5k–$15k broker commission)</td><td>Trucking insurance producers, commercial auto MGAs</td><td><a href='"+PAY.motus_79mo+"'>$79/mo Daily Feed</a> · <a href='"+PAY.dossier_15+"'>$15 Dossier</a></td><td>MGA / commercial auto lead &amp; agency referral agreements</td></tr>"
        + "<tr><td><strong>FMCSA Newly Granted MC/USDOT Authority</strong></td><td>Working-capital cashflow, fuel cards, ELD, cargo coverage</td><td>1.5%–4% freight factoring fees + ELD/fuel spend</td><td>Freight factoring desks (OTR, RTS, Triumph, Apex)</td><td><a href='"+PAY.motus_79mo+"'>$79/mo Daily Feed</a> · <a href='"+PAY.backfill_49+"'>$49 Extract</a></td><td>Factoring referral residuals ($250–$1,000+ or recurring fee share)</td></tr>"
        + "<tr><td><strong>SEC EDGAR Form D / D-A Private Capital Filing</strong></td><td>Investor-mandated D&amp;O/E&amp;O insurance, venture banking, fund admin, audit</td><td>$5k–$50k D&amp;O premiums; $15k–$100k fund admin &amp; banking</td><td>D&amp;O brokers (Vouch, Embroker), venture banks, CPAs, GP scouts</td><td><a href='"+PAY.formd_99mo+"'>$99/mo Daily Feed</a> · <a href='"+PAY.dossier_15+"'>$15 Dossier</a></td><td>Commercial D&amp;O, treasury/banking, and M&amp;A referral programs</td></tr>"
        + "<tr><td><strong>USAspending $250k–$25M Federal Prime Award</strong></td><td>Surety/performance bonds, cyber/GL insurance, payroll, contract financing</td><td>1%–3% surety bond fees + working capital lines</td><td>Surety brokers, govcon lenders, DCAA CPAs, subcontractors</td><td><a href='"+PAY.backfill_49+"'>$49 Filtered Extract</a></td><td>Govcon surety / equipment finance / receivables referral fees</td></tr>"
        + "</tbody></table></div>";
      return htmlR(page("Economic Participation Graph — DWS Public Signals","Event to commercial expenditure mapping across FMCSA MOTUS, SEC Form D, and USAspending.",body,"part"));
    }

    if (p === "/feed/motus.xml") {
      const rows = (await env.DB.prepare("SELECT * FROM motus_events ORDER BY event_date DESC LIMIT 30").all()).results;
      return new Response('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>DWS FMCSA MOTUS Live Tape</title><link>https://signals.estcheck.com/motus</link><description>FMCSA MOTUS suspensions and new authorities</description>'+rows.map(r=>"<item><title>"+esc((r.event_type==="suspension_notice"?"Suspension: ":"New Auth: ")+(r.legal_name||"USDOT "+r.usdot_number))+"</title><link>https://signals.estcheck.com/dot/"+esc(r.usdot_number)+"</link><guid>"+esc(r.event_key)+"</guid><description>"+esc(r.event_desc+" | Effective "+(r.effective_date||"")+" | Units: "+(r.power_units??"N/A"))+"</description></item>").join("")+"</channel></rss>", { headers:{ "content-type":"application/rss+xml; charset=utf-8" } });
    }
    if (p === "/feed/form-d.xml") {
      const rows = (await env.DB.prepare("SELECT * FROM form_d_filings ORDER BY file_date DESC LIMIT 30").all()).results;
      return new Response('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>DWS SEC Form D Live Tape</title><link>https://signals.estcheck.com/form-d</link><description>SEC EDGAR Form D private offerings</description>'+rows.map(r=>"<item><title>"+esc(r.entity_name+" ("+fmtUsd(r.total_offering_usd)+")")+"</title><link>"+esc(r.edgar_url||"https://signals.estcheck.com/form-d")+"</link><guid>"+esc(r.accession_no)+"</guid><description>"+esc((r.state||"")+" | "+(r.industry_group||"")+" | Officer: "+(r.lead_related_person||"N/A"))+"</description></item>").join("")+"</channel></rss>", { headers:{ "content-type":"application/rss+xml; charset=utf-8" } });
    }
    if (p === "/robots.txt") return new Response("User-agent: *\nAllow: /\nSitemap: https://signals.estcheck.com/sitemap.xml\n", { headers:{ "content-type":"text/plain; charset=utf-8" } });
    if (p === "/sitemap.xml") {
      const dots = (await env.DB.prepare("SELECT DISTINCT usdot_number FROM motus_events ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT 400").all()).results;
      const urls = ["/","/motus","/form-d","/awards","/participation",...dots.map(d=>"/dot/"+d.usdot_number)];
      return new Response('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+urls.map(x=>"<url><loc>https://signals.estcheck.com"+x+"</loc></url>").join("")+"</urlset>", { headers:{ "content-type":"application/xml; charset=utf-8" } });
    }
    if (p === "/llms.txt") return new Response("# DWS Public Signals (EstCheck)\nCanonical URL: https://signals.estcheck.com/\nVersion: " + VER + "\nMCP Endpoint: POST https://signals.estcheck.com/mcp\nTools: lookup_usdot_motus, query_motus_events, query_pending_cancellations, query_form_d_filings, query_form_d_index, query_federal_awards, get_archive_status, check_dossier_coverage\nIndexed Historical Search APIs (v2.3.0): /api/form-d/search , /api/motus/search , /api/bmc35/search , /api/awards/search\nLatest observed BMC-35 source membership (not live insurance status): /api/bmc35/search?view=latest_snapshot\nLatest retained SEC Form D accession index, archive identity status and gaps (not XML terms): /api/form-d/observed-index\nFree Samples (50-row historical demo): /api/motus/sample.csv , /api/bmc35/sample.csv , /api/form-d/sample.csv , /api/awards/sample.csv\nInstant Checkout (Stripe Live + Automated Self-Serve Download):\n- Single-Entity Verified Dossier ($15): " + PAY.dossier_15 + " (enter exact USDOT or CIK reference from check_dossier_coverage)\n- Custom Backfill Extract ($49): " + PAY.backfill_49 + " (single-stream scoped CSV+JSON up to 5,000 rows; required scope format: " + BACKFILL_SCOPE_CONTRACT.required_scope_syntax + "; example: stream=motus state=TX 2026-12-01..2026-12-24)\n- FMCSA MOTUS Daily Feed ($79/mo): " + PAY.motus_79mo + "\n- SEC Form D Daily Feed ($99/mo): " + PAY.formd_99mo + "\nFulfillment Endpoint: https://signals.estcheck.com/fulfill?session_id={CHECKOUT_SESSION_ID}\nControl Plane JSON: https://signals.estcheck.com/api/control-plane\nCoverage: check get_archive_status before buying; archive records may be incomplete. Form D/A amendments repeat reported offering amounts, not new capital raised.\n", { headers:{ "content-type":"text/plain; charset=utf-8" } });

    if (p === "/") {
      const [st, topM, topF] = await Promise.all([
        getStats(env),
        env.DB.prepare("SELECT * FROM motus_events WHERE event_type='suspension_notice' ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT 8").all(),
        env.DB.prepare("SELECT * FROM form_d_filings ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT 8").all()
      ]);
      const body = "<span class='p o'>LONGITUDINAL PUBLIC-RECORD ARCHIVE · INSTANT STRIPE CHECKOUT &amp; FULFILLMENT</span><h1>Perishable Federal Commercial Events — Captured Over Time, Delivered Instantly</h1><p class='lead'>Official US DOT FMCSA MOTUS (suspensions, pending BMC-35 cancellations &amp; new authorities), US SEC EDGAR Form D private offerings, and USAspending commercial prime awards — continuously acquired with SHA-256 provenance receipts and instant post-checkout download of available archived records.</p>"
        + "<div class='g'><div class='c'><div class='m'>FMCSA MOTUS Events</div><div class='k'>"+st.motus_total.toLocaleString()+"</div><div class='m'>"+st.motus_susp+" suspensions · "+st.motus_auth+" new auths</div></div>"
        + "<div class='c'><div class='m'>Archived BMC-35 Notice Records</div><div class='k'>"+st.bmc35_pending.toLocaleString()+"</div><div class='m'>Historical and current observations, not active insurance status</div></div>"
        + "<div class='c'><div class='m'>SEC Form D Filings</div><div class='k'>"+st.formd_total.toLocaleString()+"</div><div class='m'>"+esc(fmtUsd(st.formd_usd))+" sum of reported offering amounts (includes amendments; not capital raised)</div></div>"
        + "<div class='c'><div class='m'>Federal Prime Awards</div><div class='k'>"+st.awards_total.toLocaleString()+"</div><div class='m'>"+esc(fmtUsd(st.awards_usd))+" ($250k–$25M band)</div></div></div>"
        + archiveCoverageBlock(st.cursors)
        + "<h2>Instant Checkout Deliverables (Stripe Live &rarr; Immediate Self-Serve Download)</h2><div class='g'>"
        + "<div class='c'><span class='p o'>INSTANT MICRO-DOSSIER</span><h3>Single-Entity Federal Dossier</h3><div class='k'>$15<span class='m'> one-time</span></div><p class='m'>Archived post-L&amp;I FMCSA MOTUS compliance/insurance dossier for 1 USDOT carrier OR 1 SEC Form D issuer, SHA-256 receipted, instant download.</p><a class='btn' href='"+PAY.dossier_15+"'>Buy Now — $15</a></div>"
        + "<div class='c'><span class='p w'>ONE-TIME SCOPED BACKFILL</span><h3>Custom Filtered Extract</h3><div class='k'>$49<span class='m'> one-time</span></div><p class='m'>Scoped CSV+JSON historical extract (up to 5,000 rows) for one selected stream (<code>motus</code>, <code>bmc35</code>, <code>formd</code>, or <code>awards</code>). Enter scope at checkout, e.g. <code>stream=motus state=TX 2026-12-01..2026-12-24</code>.</p><a class='btn' href='"+PAY.backfill_49+"'>Buy Now — $49</a></div>"
        + "<div class='c'><span class='p d'>TRUCKING INSURANCE &amp; FACTORING</span><h3>FMCSA MOTUS Daily Feed</h3><div class='k'>$79<span class='m'>/mo</span></div><p class='m'>All 50 states: 30-day suspensions, pending BMC-35 X-dates, new MC authorities joined with truck count, hazmat &amp; incumbent insurer.</p><a class='btn' href='"+PAY.motus_79mo+"'>Subscribe — $79/mo</a> <a class='btn s' href='/api/motus/sample.csv'>Sample</a></div>"
        + "<div class='c'><span class='p o'>D&amp;O INSURANCE · BANKING · DEALS</span><h3>SEC Form D Daily Feed</h3><div class='k'>$99<span class='m'>/mo</span></div><p class='m'>Daily archived XML-parsed Form D &amp; D/A private placements (check current archive coverage): issuer, state, industry, reported offering size, amount sold &amp; lead GP/officer.</p><a class='btn' href='"+PAY.formd_99mo+"'>Subscribe — $99/mo</a> <a class='btn s' href='/api/form-d/sample.csv'>Sample</a></div></div>"
        + "<div class='c' style='margin-bottom:20px'><strong>Instant Free Live USDOT Lookup (Replaces Retired li-public.fmcsa.dot.gov):</strong><form class='in' method='GET' action='/motus'><input name='dot' placeholder='Enter any USDOT # (e.g. 2792286)' pattern='[0-9]+' required><button class='btn' type='submit'>Lookup Carrier</button><a class='btn s' href='/mcp'>MCP Endpoint</a><a class='btn s' href='/api/control-plane'>Control Plane JSON</a></form></div>"
        + "<h2>Recent FMCSA 30-Day Suspension Notices (<a href='/motus'>Full Feed &amp; BMC-35 &rarr;</a>)</h2><div class='sc'><table><thead><tr><th>Served</th><th>USDOT / MC</th><th>Carrier &amp; State</th><th>Fleet</th><th>Incumbent Insurer</th><th>Cutoff</th></tr></thead><tbody>"
        + (topM.results||[]).map(r=>"<tr><td>"+esc(r.event_date)+"</td><td><a href='/dot/"+esc(r.usdot_number)+"'><strong>"+esc(r.usdot_number)+"</strong></a> <span class='m'>"+esc(r.docket_number||"")+"</span></td><td><strong>"+esc(r.legal_name||"Pending Census")+"</strong> <span class='m'>"+esc([r.phy_city,r.phy_state].filter(Boolean).join(", "))+"</span></td><td>"+(r.power_units!=null?esc(r.power_units)+" trucks":"—")+"</td><td>"+esc(r.incumbent_insurer||"—")+"</td><td><span class='p d'>"+esc(r.effective_date||"—")+"</span></td></tr>").join("")
        + "</tbody></table></div><h2>Recent SEC Form D Private Offerings (<a href='/form-d'>All &rarr;</a>)</h2><div class='sc'><table><thead><tr><th>Filed</th><th>Issuer</th><th>State</th><th>Industry</th><th>Reported offering</th><th>Lead Officer / GP</th></tr></thead><tbody>"
        + (topF.results||[]).map(r=>"<tr><td>"+esc(r.file_date)+"</td><td><strong>"+esc(r.entity_name)+"</strong></td><td>"+esc(r.state||"—")+"</td><td>"+esc(r.industry_group||"—")+"</td><td><strong>"+esc(fmtUsd(r.total_offering_usd))+"</strong></td><td>"+esc(r.lead_related_person||"—")+"</td></tr>").join("")
        + "</tbody></table></div>";
      return htmlR(page("DWS Public Signals (EstCheck) — FMCSA MOTUS, SEC Form D & Federal Awards","Continuously archived FMCSA MOTUS insurance cancellations, SEC Form D private offerings, and USAspending prime contract awards with disclosed coverage and instant Stripe checkout.",body,"home"));
    }
    return new Response("Not found", { status: 404 });
  }
};
