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

export function normalizeEftsFormDHits(hits, fallbackDate) {
  const uniq = new Map();
  for (const h of hits || []) {
    const s = h?._source || {};
    const ft = normalizeFormDType(s.form || s.file_type || "D");
    if (!ft) continue;
    const adsh = typeof s.adsh === "string" ? s.adsh.trim() : "";
    const rawCik = Array.isArray(s.ciks) && s.ciks.length > 0 ? Number(s.ciks[0]) : NaN;
    if (!adsh || !Number.isFinite(rawCik) || rawCik <= 0) continue;
    if (!uniq.has(adsh)) {
      uniq.set(adsh, {
        adsh,
        cik: String(rawCik),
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
}) {
  const eftsHeaders = { "user-agent": userAgent, accept: "application/json" };
  const allHits = [];
  let upstreamTotal = 0;
  let exactTotal = false;
  let pagesFetched = 0;
  let partialIndex = false;
  let indexWarning = null;
  const markPartial = (warning) => {
    partialIndex = true;
    indexWarning = indexWarning ? indexWarning + "; " + warning : warning;
  };

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    const from = pageIdx * 100;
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
      j = await res.json();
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
    return { filings: [], upstreamTotal: 0, pagesFetched, sourceMode: "sec_efts_root_d", partialIndex: false, indexWarning: null };
  }

  if (allHits.length > 0) {
    const filings = normalizeEftsFormDHits(allHits, enddt);
    if (!exactTotal || filings.length !== upstreamTotal) {
      markPartial("EFTS normalized accession coverage " + filings.length + "/" + (exactTotal ? upstreamTotal : "unknown") +
        (pagesFetched >= maxPages ? " (page cap reached)" : ""));
    }
    return {
      filings,
      upstreamTotal: Math.max(upstreamTotal, filings.length),
      pagesFetched,
      sourceMode: partialIndex ? "sec_efts_partial" : "sec_efts_root_d",
      partialIndex,
      indexWarning,
    };
  }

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
  const atomText = await atomRes.text();
  const filings = parseEdgarAtomFormD(atomText, enddt);
  if (filings.length === 0) {
    throw new Error((indexWarning ? indexWarning + "; " : "") + "SEC EDGAR Atom fallback returned 0 Form D/D-A filings");
  }
  return {
    filings,
    upstreamTotal: filings.length,
    pagesFetched: 1,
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
