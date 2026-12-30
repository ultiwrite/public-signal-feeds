// Resilient SEC EDGAR Form D & D/A Index Acquisition & XML Parsing
// SEC EFTS maps `forms=D` to `root_forms: ["D"]`, returning BOTH Form D and Form D/A filings.
// Querying `forms=D/A` separately triggers SEC EFTS HTTP 500 errors and duplicates burst load.

export const FORM_D_ROLLING_WINDOW_DAYS = 7;
export const FORM_D_MAX_PAGES = 6;
export const SEC_POLITE_DELAY_MS = 140;

const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const xTag = (xml, t) => {
  const m = String(xml || "").match(new RegExp("<" + t + ">([\\s\\S]*?)</" + t + ">", "i"));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim() : null;
};

export const xDec = (s) =>
  s
    ? String(s)
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;|&#39;/g, "'")
    : null;

export const xNum = (xml, t) => {
  const r = xTag(xml, t);
  if (!r) return null;
  const n = Number(r.replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

export function normalizeFormDType(raw) {
  const v = String(raw || "").trim().toUpperCase();
  if (v === "D" || v === "D/A") return v;
  return null;
}

export function normalizeEftsFormDHits(hits, fallbackDate, strict = false) {
  const uniq = new Map(), conflicts = new Set();
  for (const h of hits || []) {
    const s = h?._source || {};
    const ft = normalizeFormDType(s.form || s.file_type || (strict ? "" : "D"));
    if (!ft) continue;
    const adsh = typeof s.adsh === "string" ? s.adsh.trim() : "";
    const rawCik = Array.isArray(s.ciks) && s.ciks.length > 0 ? Number(s.ciks[0]) : NaN;
    if (!adsh || !Number.isFinite(rawCik) || rawCik <= 0) continue;
    if(strict){
      if(!validAccession(adsh)||!validDay(s.file_date)||!validCik(s.ciks?.[0]))continue;
      mergeAccession(uniq,{adsh,cik:String(rawCik),cikCandidates:[...new Set((s.ciks||[]).map(validCik).filter(Boolean))],
        fd:s.file_date,ft,fb:s.display_names?.[0]||"Unknown"},conflicts);
      continue;
    }
    if (!uniq.has(adsh)) {
      uniq.set(adsh, {
        adsh,
        cik: String(rawCik),
        cikCandidates: [...new Set((s.ciks || []).map(validCik).filter(Boolean))],
        fd: typeof s.file_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.file_date) ? s.file_date : fallbackDate,
        ft,
        fb: s.display_names?.[0] || "Unknown",
      });
    }
  }
  return [...uniq.values()].sort((a, b) => b.fd.localeCompare(a.fd) || b.adsh.localeCompare(a.adsh));
}

export function parseEdgarAtomFormD(atomXml, fallbackDate) {
  const uniq = new Map();
  const entries = String(atomXml || "").match(/<entry>[\s\S]*?<\/entry>/gi) || [];
  for (const entry of entries) {
    const catMatch = entry.match(/<category[^>]*\bterm="([^"]+)"/i);
    const ft = normalizeFormDType(catMatch?.[1]);
    if (!ft) continue;

    const idMatch = entry.match(/accession-number=([0-9]{10}-[0-9]{2}-[0-9]{6})/i);
    const sumAccMatch = entry.match(/AccNo:(?:&lt;\/b&gt;|<\/b>)?\s*([0-9]{10}-[0-9]{2}-[0-9]{6})/i);
    const adsh = (idMatch?.[1] || sumAccMatch?.[1] || "").trim();

    const linkCik = entry.match(/\/Archives\/edgar\/data\/0*(\d+)\//i);
    const titleRaw = xDec(xTag(entry, "title")) || "";
    const titleCik = titleRaw.match(/\(0*(\d{1,10})\)/);
    const cikNum = Number(linkCik?.[1] || titleCik?.[1] || NaN);
    if (!adsh || !Number.isFinite(cikNum) || cikNum <= 0) continue;

    const filedMatch = entry.match(/Filed:(?:&lt;\/b&gt;|<\/b>)?\s*(\d{4}-\d{2}-\d{2})/i);
    const fd = filedMatch?.[1] || fallbackDate;
    const nameMatch = titleRaw.match(/^(?:D\/A|D)\s*-\s*(.+?)\s*\(\d+\)/i);
    const fb = (nameMatch?.[1] || titleRaw || "Unknown").trim();

    if (!uniq.has(adsh)) {
      uniq.set(adsh, { adsh, cik: String(cikNum), fd, ft, fb });
    }
  }
  return [...uniq.values()].sort((a, b) => b.fd.localeCompare(a.fd) || b.adsh.localeCompare(a.adsh));
}

export async function fetchWithSecRetry(
  url,
  headers,
  { fetchImpl = fetch, sleepImpl = defaultSleep, maxRetries = 2, baseDelayMs = 300 } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(url, { headers });
      if (res.ok || !RETRYABLE_HTTP_STATUS.has(res.status) || attempt === maxRetries) {
        return res;
      }
      const retryAfter=res.headers.get("retry-after");
      if(res.status===429&&retryAfter){
        const seconds=Number(retryAfter);
        const delay=Number.isFinite(seconds)?seconds*1000:Date.parse(retryAfter)-Date.now();
        if(!Number.isFinite(delay)||delay>2000)return res;
        await sleepImpl(Math.max(0,delay));
      }
      lastError = new Error("HTTP " + res.status);
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) throw err;
    }
    await sleepImpl(baseDelayMs * (attempt + 1));
  }
  throw lastError || new Error("SEC request failed");
}

export async function fetchSecFormDIndex({
  startdt,
  enddt,
  userAgent,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  maxPages = FORM_D_MAX_PAGES,
  pageDelayMs = SEC_POLITE_DELAY_MS,
  allowAtomFallback = true,
}) {
  const eftsHeaders = { "user-agent": userAgent, accept: "application/json" };
  const allHits = [];
  let upstreamTotal = 0;
  let exactTotal = false;
  let pagesFetched = 0;
  let pagesAttempted = 0;
  let partialIndex = false;
  let indexWarning = null;
  const markPartial = (warning) => {
    partialIndex = true;
    indexWarning = indexWarning ? indexWarning + "; " + warning : warning;
  };

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    const from = pageIdx * 100;
    pagesAttempted += 1;
    if (pageIdx > 0 && pageDelayMs > 0) await sleepImpl(pageDelayMs);
    const url =
      "https://efts.sec.gov/LATEST/search-index?forms=D&dateRange=custom&startdt=" +
      encodeURIComponent(startdt) +
      "&enddt=" +
      encodeURIComponent(enddt) +
      "&from=" +
      from;

    let res;
    try {
      res = await fetchWithSecRetry(url, eftsHeaders, { fetchImpl, sleepImpl, maxRetries: 2 });
    } catch (err) {
      if (pageIdx === 0) {
        indexWarning = "EFTS page 0 network error: " + String(err?.message || err);
        break;
      }
      partialIndex = true;
      indexWarning = "EFTS stopped at from=" + from + " (" + String(err?.message || err) + ")";
      break;
    }

    if (!res.ok) {
      if (pageIdx === 0) {
        indexWarning = "SEC EFTS (D) HTTP " + res.status;
        break;
      }
      partialIndex = true;
      indexWarning = "SEC EFTS (D) HTTP " + res.status + " at from=" + from + " (preserved earlier pages)";
      break;
    }

    let j;
    try {
      j = JSON.parse((await readBoundedSecText(res, 2 * 1024 * 1024)).text);
    } catch {
      markPartial("EFTS invalid JSON at from=" + from);
      break;
    }
    if (!Array.isArray(j?.hits?.hits)) {
      markPartial("EFTS missing hits at from=" + from);
      break;
    }
    const total = j?.hits?.total;
    const hasTotal = Number.isSafeInteger(total?.value) && total.value >= 0;
    const isExact = hasTotal && (total.relation === undefined || total.relation === "eq");
    if (pageIdx === 0) {
      upstreamTotal = hasTotal ? total.value : 0;
      exactTotal = isExact;
      if (!isExact) markPartial("EFTS total absent or lower bound");
    } else if (!isExact || !exactTotal || total.value !== upstreamTotal) {
      markPartial("EFTS total changed or is not exact at from=" + from);
      exactTotal = false;
    }
    const batch = j.hits.hits;
    allHits.push(...batch);
    pagesFetched += 1;
    if (batch.length < 100 || (exactTotal && allHits.length >= upstreamTotal)) break;
  }

  // A genuine zero-match index is a successful, bounded observation, not an outage.
  if (pagesFetched > 0 && exactTotal && upstreamTotal === 0 && allHits.length === 0 && !partialIndex) {
    return { filings: [], upstreamTotal: 0, pagesFetched, pagesAttempted, sourceMode: "sec_efts_root_d", partialIndex: false, indexWarning: null };
  }

  if (allHits.length > 0) {
    const filings = normalizeEftsFormDHits(allHits, enddt, !allowAtomFallback);
    if (!exactTotal || filings.length !== upstreamTotal) {
      markPartial("EFTS normalized accession coverage " + filings.length + "/" + (exactTotal ? upstreamTotal : "unknown") +
        (pagesFetched >= maxPages ? " (page cap reached)" : ""));
    }
    return {
      filings,
      upstreamTotal: Math.max(upstreamTotal, filings.length),
      pagesFetched,
      pagesAttempted,
      sourceMode: partialIndex ? "sec_efts_partial" : "sec_efts_root_d",
      partialIndex,
      indexWarning,
    };
  }

  if (!allowAtomFallback) return {
    filings: [], upstreamTotal, pagesFetched, pagesAttempted,
    sourceMode: "sec_efts_partial", partialIndex: true,
    indexWarning: indexWarning || "EFTS did not establish matching filings",
  };

  // Fallback to official SEC EDGAR browse-edgar Atom current feed if EFTS page 0 failed
  const atomUrl =
    "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=D&company=&dateb=&owner=include&start=0&count=100&output=atom";
  const atomRes = await fetchWithSecRetry(
    atomUrl,
    { "user-agent": userAgent, accept: "application/atom+xml,application/xml" },
    { fetchImpl, sleepImpl, maxRetries: 2 },
  );
  if (!atomRes.ok) {
    throw new Error((indexWarning ? indexWarning + "; " : "") + "SEC EDGAR Atom fallback HTTP " + atomRes.status);
  }
  const atomText = (await readBoundedSecText(atomRes, 2 * 1024 * 1024)).text;
  const filings = parseEdgarAtomFormD(atomText, enddt);
  if (filings.length === 0) {
    throw new Error((indexWarning ? indexWarning + "; " : "") + "SEC EDGAR Atom fallback returned 0 Form D/D-A filings");
  }
  return {
    filings,
    upstreamTotal: filings.length,
    pagesFetched: 1,
    pagesAttempted: pagesAttempted + 1,
    sourceMode: "edgar_atom_fallback",
    partialIndex: true,
    indexWarning: indexWarning || "EFTS returned 0 hits; served via EDGAR Atom fallback",
  };
}

export function parseFormDPrimaryXml(xml, fallbackName) {
  const rel = xTag(xml, "relatedPersonInfo");
  const lp = rel
    ? ((xDec(xTag(rel, "firstName")) || "") + " " + (xDec(xTag(rel, "lastName")) || "")).trim() || null
    : null;
  const fsRaw = xTag(xml, "dateOfFirstSale");
  const fs = fsRaw ? xTag(fsRaw, "value") || fsRaw : null;
  return {
    entityName: xDec(xTag(xml, "entityName")) || fallbackName,
    entityType: xDec(xTag(xml, "entityType")),
    state: xDec(xTag(xml, "stateOrCountryDescription")) || xDec(xTag(xml, "stateOrCountry")),
    city: xDec(xTag(xml, "city")),
    industryGroup: xDec(xTag(xml, "industryGroupType")) || "Other",
    totalOfferingUsd: xNum(xml, "totalOfferingAmount"),
    totalSoldUsd: xNum(xml, "totalAmountSold"),
    minInvestmentUsd: xNum(xml, "minimumInvestmentAccepted"),
    firstSaleDate: fs && /^\d{4}-\d{2}-\d{2}$/.test(fs) ? fs : null,
    leadRelatedPerson: lp,
    hasSalesComp: /<recipientName>/.test(xml) ? 1 : 0,
  };
}

// SEC's daily master files are filing-level indexes, not full-text document
// hit counts. Today's index is not finalized. Never treat an unavailable
// daily file, holiday, search cap, conflicting accession or empty response as
// proof of complete coverage.
const validAccession = value => /^[0-9]{10}-[0-9]{2}-[0-9]{6}$/.test(String(value || ""));
function validCik(value) {
  const raw = String(value || "");
  if (!/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 && Number.isSafeInteger(n) ? String(n) : null;
}
const validDay = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
  new Date(Date.parse(day)).toISOString().slice(0,10) === day;

export async function readBoundedSecText(response, maxBytes) {
  if (!response.body) throw new Error("SEC response has no body");
  const reader = response.body.getReader(), parts = [];
  let count = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      count += value.byteLength;
      if (count > maxBytes) throw new Error("SEC response exceeds bounded byte limit");
      parts.push(value);
    }
  } finally { try { await reader.cancel(); } catch {} reader.releaseLock(); }
  const bytes = new Uint8Array(count);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)), b=>b.toString(16).padStart(2,"0")).join("");
  return {text:new TextDecoder().decode(bytes), sha256:digest, bytes:count};
}

function mergeAccession(map, item, conflicts) {
  if (conflicts.has(item.adsh)) return;
  const old = map.get(item.adsh);
  if (!old) { map.set(item.adsh,item);return; }
  if (old.fd !== item.fd || old.ft !== item.ft) {
    conflicts.add(item.adsh);map.delete(item.adsh);return;
  }
  const ciks = [...new Set([...(old.cikCandidates || [old.cik]), ...(item.cikCandidates || [item.cik])])].sort((a,b)=>Number(a)-Number(b));
  const accessionCik = validCik(item.adsh.slice(0,10));
  const selected = ciks.includes(accessionCik) ? accessionCik : ciks[0];
  map.set(item.adsh, {...(selected === item.cik ? item : old),cik:selected,cikCandidates:ciks});
}

export function parseSecDailyMaster(text, day) {
  if (!validDay(day)) throw new Error("Invalid SEC daily date");
  const lines = String(text || "").split(/\r?\n/);
  const header = lines.findIndex(x=>/^CIK\|Company Name\|Form Type\|Date Filed\|File ?Name$/i.test(x.trim()));
  if (header < 0 || !lines.slice(0,header).some(x=>x.includes("Daily Index of EDGAR Dissemination Feed"))) throw new Error("Invalid SEC daily master header");
  const publishedLine=lines.slice(0,header).find(x=>x.startsWith("Last Data Received:"));
  const publishedValue=publishedLine?.split(":").slice(1).join(":").trim();
  if(!publishedValue||!Number.isFinite(Date.parse(publishedValue+" UTC"))||new Date(Date.parse(publishedValue+" UTC")).toISOString().slice(0,10)!==day)throw new Error("SEC daily index date mismatch");
  const map=new Map(), conflicts=new Set(), observed=[];let allRows=0, formRows=0, invalid=0;
  for (const raw of lines.slice(header+1)) {
    const line=raw.trim();
    if (!line || /^-+$/.test(line)) continue;
    const parts=line.split("|");
    if (parts.length !== 5) { invalid++;continue; }
    allRows++;
    const [cikRaw,fb,ftRaw,fdRaw,filename]=parts;
    const fd=fdRaw.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
    if(!validDay(fd)||fd>day){invalid++;continue;}
    const ft=normalizeFormDType(ftRaw);
    if (!ft) continue;
    formRows++;
    const m=filename.match(/^edgar\/data\/(\d+)\/([0-9]{10}-[0-9]{2}-[0-9]{6})\.txt$/i);
    const cik=validCik(cikRaw);
    if (!m || !cik || validCik(m[1]) !== cik || !fb.trim()) {invalid++;continue;}
    observed.push({adsh:m[2],cik,fd,ft});
    mergeAccession(map,{adsh:m[2],cik,cikCandidates:[cik],fd,ft,fb:fb.trim(),disseminationDay:day},conflicts);
  }
  if (!allRows) throw new Error("SEC daily master did not contain filing records");
  return {filings:[...map.values()], observed, formRows, allRows, lateFiledRows:[...map.values()].filter(x=>x.fd!==day).length, invalidRows:invalid, conflictingAccessions:[...conflicts], complete:invalid===0&&conflicts.size===0};
}

function dailyMasterUrl(day) {
  const quarter=Math.floor((Number(day.slice(5,7))-1)/3)+1;
  return "https://www.sec.gov/Archives/edgar/daily-index/"+day.slice(0,4)+"/QTR"+quarter+"/master."+day.replaceAll("-","")+".idx";
}

export async function fetchSecFormDWindow({
  startdt,enddt,userAgent,fetchImpl=fetch,sleepImpl=defaultSleep,pageDelayMs=SEC_POLITE_DELAY_MS,
  maxEftsPages=24,maxDayPages=6,
}) {
  if (!validDay(startdt)||!validDay(enddt)||startdt>enddt) throw new Error("Invalid SEC date window");
  if(!Number.isSafeInteger(maxEftsPages)||maxEftsPages<1||maxEftsPages>24||!Number.isSafeInteger(maxDayPages)||maxDayPages<1||maxDayPages>6)throw new Error("Invalid SEC page budget");
  const dates=[];
  for(let ms=Date.parse(startdt);ms<=Date.parse(enddt);ms+=86400000) {
    if(dates.length>=8)throw new Error("SEC window exceeds 8-day bound");
    dates.push(new Date(ms).toISOString().slice(0,10));
  }
  const merged=new Map(),conflicts=new Set(),days=[];let eftsPagesUsed=0,partialIndex=false,rateLimited=false;
  for(const day of dates) {
    if(rateLimited){days.push({day,source:"deferred_rate_limit",complete:false});partialIndex=true;continue;}
    if(days.length&&pageDelayMs>0)await sleepImpl(pageDelayMs);
    const dow=new Date(day).getUTCDay();
    let masterError=null;
    // Only completed weekdays are candidates for a published daily index.
    if(day!==enddt&&dow!==0&&dow!==6) {
      const url=dailyMasterUrl(day);
      try {
        const response=await fetchWithSecRetry(url,{"user-agent":userAgent,accept:"text/plain,*/*;q=0.5"},{fetchImpl,sleepImpl,maxRetries:1});
        if(!response.ok)throw new Error("HTTP "+response.status);
        const payload=await readBoundedSecText(response,4*1024*1024);
        const dayIndex=parseSecDailyMaster(payload.text,day);
        for(const id of dayIndex.conflictingAccessions){conflicts.add(id);merged.delete(id);}
        for(const item of dayIndex.filings)mergeAccession(merged,item,conflicts);
        days.push({day,source:"sec_daily_master",url,sourceSha256:payload.sha256,sourceBytes:payload.bytes,
          rawFormRows:dayIndex.formRows,uniqueAccessions:dayIndex.filings.length,lateFiledAccessions:dayIndex.lateFiledRows,invalidRows:dayIndex.invalidRows,
          observations:dayIndex.observed,
          conflictingAccessions:dayIndex.conflictingAccessions.length,complete:dayIndex.complete});
        partialIndex ||= !dayIndex.complete;
        continue;
      }catch(err){masterError=String(err?.message||err).slice(0,120);
        if(masterError==="HTTP 429"){rateLimited=true;partialIndex=true;days.push({day,source:"deferred_rate_limit",masterError,complete:false});continue;}
      }
    }
    // Existing official EFTS access is a separately labeled observation for
    // dates without a published/readable master; no current-feed substitution
    // or retry of a denied daily-index resource.
    const left=maxEftsPages-eftsPagesUsed;
    const budget=Math.min(maxDayPages,left);
    if(budget<=0){
      days.push({day,source:"deferred_budget",complete:false,masterError});
      partialIndex=true;continue;
    }
    if(pageDelayMs>0)await sleepImpl(pageDelayMs);
    const result=await fetchSecFormDIndex({startdt:day,enddt:day,userAgent,fetchImpl,sleepImpl,pageDelayMs,maxPages:budget,allowAtomFallback:false});
    eftsPagesUsed+=result.pagesAttempted??budget;
    if(/HTTP 429/.test(result.indexWarning||""))rateLimited=true;
    let invalid=0;
    for(const item of result.filings) {
      if(item.fd!==day||!validAccession(item.adsh)||!validCik(item.cik)){invalid++;continue;}
      mergeAccession(merged,item,conflicts);
    }
    days.push({day,source:result.sourceMode,masterError,reportedSearchHits:result.upstreamTotal,
      uniqueAccessions:result.filings.length-invalid,invalidRows:invalid,searchPartial:result.partialIndex,
      indexWarning:result.indexWarning,complete:false,observations:result.filings.filter(x=>x.fd===day&&validAccession(x.adsh)&&validCik(x.cik)).map(({adsh,cik,cikCandidates,fd,ft})=>({adsh,cikCandidates:cikCandidates||[cik],fd,ft}))});
    partialIndex=true; // Even exact search hit totals are not a filing census.
  }
  if(!days.some(d=>d.source==="sec_daily_master"||d.source.startsWith("sec_efts")&&(!d.indexWarning||d.uniqueAccessions>0)))throw new Error("SEC window unavailable; prior cursor retained");
  const filings=[...merged.values()].sort((a,b)=>a.fd.localeCompare(b.fd)||a.adsh.localeCompare(b.adsh));
  partialIndex ||= conflicts.size>0;
  if(filings.length>5000)throw new Error("SEC distinct accession bound exceeded");
  return {filings,upstreamTotal:filings.filter(x=>x.fd>=startdt&&x.fd<=enddt).length,pagesFetched:eftsPagesUsed,sourceMode:"sec_daily_master_efts_partitioned",
    partialIndex,rateLimited,coverageBasis:partialIndex?"observed_unique_accessions_not_full_window":"daily_master_unique_accessions",
    conflictingAccessions:[...conflicts],days,indexWarning:partialIndex?"One or more days have provisional/search-only or incomplete index coverage":null};
}

export function validateFormDXml(xml, filing) {
  const text=String(xml||"").trim();
  if(!/<edgarSubmission(?:\s[^>]*)?>/i.test(text)||!/<\/edgarSubmission>\s*$/i.test(text))return null;
  const primary=xTag(text,"primaryIssuer");
  const cik=validCik(xTag(primary,"cik"));
  const allowed=new Set((filing.cikCandidates||[filing.cik]).map(validCik).filter(Boolean));
  if(!primary||!cik||!allowed.has(cik)||normalizeFormDType(xTag(text,"submissionType"))!==filing.ft||
    xTag(text,"testOrLive")!=="LIVE"||!xTag(primary,"entityName")||!xTag(text,"offeringData"))return null;
  const parsed=parseFormDPrimaryXml(text,filing.fb);
  return {cik,parsed:{...parsed,entityName:xDec(xTag(primary,"entityName")),
    entityType:xDec(xTag(primary,"entityType")),state:xDec(xTag(primary,"stateOrCountryDescription"))||xDec(xTag(primary,"stateOrCountry")),
    city:xDec(xTag(primary,"city"))}};
}

export function formDArchiveMembership(filings, rows) {
  const dbByKey=new Map(rows.map(row=>[row.accession_no,row])),missing=[],conflicting=[],matched=[];
  for(const f of filings) {
    const row=dbByKey.get(f.adsh);
    if(!row){missing.push(f);continue;}
    const allowed=(f.cikCandidates||[f.cik]).map(validCik);
    if(row.file_date===f.fd&&row.form_type===f.ft&&allowed.includes(validCik(row.cik)))matched.push(f.adsh);
    else conflicting.push(f.adsh);
  }
  return {matched,missing,conflicting};
}

// A permanently unavailable XML must not monopolize the first page of work.
export function selectFormDWindowAttempt(missing,startdt,enddt,maxNew,previousNotes=""){
  const current=f=>f.fd>=startdt&&f.fd<=enddt;
  const key=f=>f.fd+"|"+f.adsh;
  const advance=(items,tag,count)=>{
    const sorted=[...items].sort((a,b)=>key(a).localeCompare(key(b)));
    const prior=String(previousNotes||"").match(new RegExp("(?:^|, )"+tag+"=([0-9-]+\\|[0-9-]+)"))?.[1]||"";
    const i=sorted.findIndex(f=>key(f)>prior);
    const rotated=i>0?[...sorted.slice(i),...sorted.slice(0,i)]:sorted;
    const selected=rotated.slice(0,count);
    return {selected,next:selected.length?key(selected[selected.length-1]):prior};
  };
  const late=advance(missing.filter(f=>!current(f)),"late_attempt_after",Math.min(5,maxNew));
  const normal=advance(missing.filter(current),"current_attempt_after",maxNew-late.selected.length);
  return {todo:[...late.selected,...normal.selected],lateAfter:late.next,currentAfter:normal.next};
}

export function projectFormDCursor(cursor){
  if(!cursor||cursor.stream!=="sec_form_d")return cursor;
  const basis=String(cursor.notes||"").match(/(?:^|, )coverage_basis=(observed_unique_accessions_not_full_window|daily_master_unique_accessions)(?:,|$)/)?.[1]||"legacy_unverified_denominator";
  return {...cursor,coverage_basis:basis,
    coverage_of_discovered_only:basis!=="daily_master_unique_accessions",
    full_window_coverage_established:basis==="daily_master_unique_accessions"&&cursor.status==="complete"};
}
