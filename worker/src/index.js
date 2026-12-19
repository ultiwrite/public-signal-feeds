/**
 * DWS Public Signals — Autonomous Longitudinal Commercial Signal Engine
 *
 * Streams:
 *   1. FMCSA MOTUS Post-L&I Carrier Insurance Suspensions, Pending Cancellations & New Authorities
 *      Official US DOT Socrata datasets: e67p-xyd5, dm5j-zc6c, az4n-8mr2, inys-ebih, 3uet-3z4i
 *   2. SEC EDGAR Live Form D / D/A Private Capital Offerings & Executive Sponsor Filings
 *      Official SEC EDGAR search-index + primary_doc.xml
 *
 * Storage:
 *   - D1 (env.DB): Normalized deduplicated longitudinal records, harvest SHA-256 receipts, buyer orders
 *   - R2 (env.ARCHIVE): Content-addressed raw upstream snapshots (SHA-256 verified)
 *
 * Strict Compliance:
 *   - 100% public US federal government open data (US DOT FMCSA & US SEC EDGAR)
 *   - Bulk CSV/JSON exports omit personal phone/email fields for strict TCPA/DNC hygiene
 *   - Explicit FCRA non-eligibility notice on all carrier data exports
 *   - Strict cash-basis revenue accounting (never inflates inquiries/samples as revenue)
 */

const SERVICE_VERSION = "1.0.0";
const SEC_UA = "DWS-Public-Signals/1.0 (dennisl@dwsoffshorepartners.com)";
const DOT_UA = "DWS-Public-Signals/1.0";

const ALLOWED_SKUS = new Set([
  "motus-daily-feed-79mo",
  "formd-daily-feed-99mo",
  "custom-backfill-extract-49",
  "institutional-archive-license",
]);

function escHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function csvCell(v) {
  const s = String(v ?? "").replace(/\r?\n/g, " ");
  if (/[",]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function sha256Hex(input) {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function ymdCompact(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function ymdIso(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  return d.toISOString().slice(0, 10);
}

function fmtCompactDate(s) {
  if (!s) return "";
  const clean = String(s).replace(/[^0-9]/g, "");
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  return String(s);
}

function fmtUsd(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "Undisclosed / Indefinite";
  const num = Number(n);
  if (num >= 1_000_000_000) return `$${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `$${Math.round(num).toLocaleString("en-US")}`;
  return `$${num}`;
}

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=120",
      ...extraHeaders,
    },
  });
}

function htmlResp(body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      ...extraHeaders,
    },
  });
}

async function socrataFetch(datasetId, params) {
  const qs = new URLSearchParams(params);
  const url = `https://data.transportation.gov/resource/${datasetId}.json?${qs.toString()}`;
  const res = await fetch(url, {
    headers: { "user-agent": DOT_UA, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Socrata ${datasetId} HTTP ${res.status}`);
  return res.json();
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function archiveBlob(env, prefix, payloadText) {
  const hash = await sha256Hex(payloadText);
  const day = ymdIso(0);
  const r2Key = `${prefix}/${day}/${hash}.json`;
  const existing = await env.ARCHIVE.head(r2Key);
  if (!existing) {
    await env.ARCHIVE.put(r2Key, payloadText, {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: { sha256: hash, observed_utc: new Date().toISOString() },
    });
  }
  return { hash, r2Key };
}

async function harvestMotus(env) {
  const startedAt = new Date().toISOString();
  const runId = `motus-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const revSince = ymdCompact(5);
    const authSince = ymdCompact(3);

    const [revs, auths] = await Promise.all([
      socrataFetch("e67p-xyd5", {
        $where: `order1_serve_date >= '${revSince}'`,
        $order: "order1_serve_date DESC",
        $limit: "120",
      }),
      socrataFetch("dm5j-zc6c", {
        $where: `status_change_date >= '${authSince}' AND op_auth_status = 'Active'`,
        $order: "status_change_date DESC",
        $limit: "120",
      }),
    ]);

    const rawEvents = [];
    for (const r of revs) {
      if (!r.usdot_number) continue;
      rawEvents.push({
        event_key: `susp:${r.usdot_number}:${r.docket_number || ""}:${r.order1_serve_date || ""}`,
        event_type: "suspension_notice",
        usdot_number: String(r.usdot_number).trim(),
        docket_number: r.docket_number ? String(r.docket_number).trim() : null,
        op_auth_type: r.op_auth_type || null,
        event_date: fmtCompactDate(r.order1_serve_date),
        effective_date: fmtCompactDate(r.order1_effective_date),
        event_desc: r.order1_type_desc || "Operating Authority Involuntary Suspension Notice",
      });
    }
    for (const a of auths) {
      if (!a.usdot_number) continue;
      rawEvents.push({
        event_key: `auth:${a.usdot_number}:${a.docket_number || ""}:${a.status_change_date || ""}`,
        event_type: "new_authority",
        usdot_number: String(a.usdot_number).trim(),
        docket_number: a.docket_number ? String(a.docket_number).trim() : null,
        op_auth_type: a.op_auth_type || null,
        event_date: fmtCompactDate(a.status_change_date),
        effective_date: fmtCompactDate(a.status_change_date),
        event_desc: a.reason || "Operating Authority Granted Active",
      });
    }

    const uniqueDots = [...new Set(rawEvents.map((e) => e.usdot_number).filter((d) => /^\d+$/.test(d)))];
    const censusMap = new Map();
    const carrierMap = new Map();
    const insMap = new Map();

    // Batch enrich in chunks of 60 DOTs to stay fast and bounded
    for (const batch of chunk(uniqueDots.slice(0, 180), 60)) {
      const inList = batch.map((d) => `'${d}'`).join(",");
      const [censusRows, carrierRows, insRows] = await Promise.all([
        socrataFetch("az4n-8mr2", {
          $select: "dot_number,legal_name,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind",
          $where: `dot_number in (${inList})`,
          $limit: "100",
        }).catch(() => []),
        socrataFetch("inys-ebih", {
          $select: "usdot_number,docket_number,legal_name,bus_city,bus_state_code,bus_zip_code,min_cov_amount,bipd_file,bus_undeliverable_mail",
          $where: `usdot_number in (${inList})`,
          $limit: "150",
        }).catch(() => []),
        socrataFetch("3uet-3z4i", {
          $select: "usdot_number,insurance_company_name,cancl_effective_date,max_cov_amount",
          $where: `usdot_number in (${inList})`,
          $order: "cancl_effective_date DESC",
          $limit: "200",
        }).catch(() => []),
      ]);

      for (const c of censusRows) {
        if (c.dot_number) censusMap.set(String(c.dot_number).trim(), c);
      }
      for (const m of carrierRows) {
        if (m.usdot_number && (!carrierMap.has(String(m.usdot_number).trim()) || m.legal_name)) {
          carrierMap.set(String(m.usdot_number).trim(), m);
        }
      }
      for (const i of insRows) {
        const u = i.usdot_number ? String(i.usdot_number).trim() : "";
        if (u && i.insurance_company_name && !insMap.has(u)) {
          insMap.set(u, i);
        }
      }
    }

    const payloadJson = JSON.stringify({
      captured_utc: startedAt,
      counts: { revs: revs.length, auths: auths.length, enriched_dots: uniqueDots.length },
      revs: revs.slice(0, 120),
      auths: auths.slice(0, 120),
    });
    const { hash, r2Key } = await archiveBlob(env, "motus", payloadJson);

    const nowUtc = new Date().toISOString();
    const stmts = [];
    for (const ev of rawEvents) {
      const cen = censusMap.get(ev.usdot_number) || {};
      const car = carrierMap.get(ev.usdot_number) || {};
      const ins = insMap.get(ev.usdot_number) || {};
      const legalName = cen.legal_name || car.legal_name || null;
      const city = cen.phy_city || car.bus_city || null;
      const state = cen.phy_state || car.bus_state_code || null;
      const zip = cen.phy_zip || car.bus_zip_code || null;
      const powerUnits = cen.power_units !== undefined && cen.power_units !== null ? Number(cen.power_units) : null;
      const drivers = cen.total_drivers !== undefined && cen.total_drivers !== null ? Number(cen.total_drivers) : null;
      const minCov = car.min_cov_amount !== undefined ? Number(car.min_cov_amount) : null;
      const bipdFile = car.bipd_file !== undefined ? Number(car.bipd_file) : null;

      stmts.push(
        env.DB.prepare(
          `INSERT INTO motus_events (
            event_key, event_type, usdot_number, docket_number, legal_name, op_auth_type,
            event_date, effective_date, event_desc, phy_city, phy_state, phy_zip,
            power_units, total_drivers, add_date, hm_ind, min_cov_amount, bipd_file,
            incumbent_insurer, cancl_effective_date, undeliverable_mail,
            first_observed_utc, last_seen_utc, source_sha256, r2_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(event_key) DO UPDATE SET
            legal_name = COALESCE(excluded.legal_name, motus_events.legal_name),
            phy_city = COALESCE(excluded.phy_city, motus_events.phy_city),
            phy_state = COALESCE(excluded.phy_state, motus_events.phy_state),
            phy_zip = COALESCE(excluded.phy_zip, motus_events.phy_zip),
            power_units = COALESCE(excluded.power_units, motus_events.power_units),
            total_drivers = COALESCE(excluded.total_drivers, motus_events.total_drivers),
            add_date = COALESCE(excluded.add_date, motus_events.add_date),
            min_cov_amount = COALESCE(excluded.min_cov_amount, motus_events.min_cov_amount),
            bipd_file = COALESCE(excluded.bipd_file, motus_events.bipd_file),
            incumbent_insurer = COALESCE(excluded.incumbent_insurer, motus_events.incumbent_insurer),
            cancl_effective_date = COALESCE(excluded.cancl_effective_date, motus_events.cancl_effective_date),
            last_seen_utc = excluded.last_seen_utc`
        ).bind(
          ev.event_key,
          ev.event_type,
          ev.usdot_number,
          ev.docket_number || car.docket_number || null,
          legalName,
          ev.op_auth_type,
          ev.event_date,
          ev.effective_date,
          ev.event_desc,
          city,
          state,
          zip,
          Number.isFinite(powerUnits) ? powerUnits : null,
          Number.isFinite(drivers) ? drivers : null,
          cen.add_date ? fmtCompactDate(cen.add_date) : null,
          cen.hm_ind || null,
          Number.isFinite(minCov) ? minCov : null,
          Number.isFinite(bipdFile) ? bipdFile : null,
          ins.insurance_company_name || null,
          ins.cancl_effective_date ? fmtCompactDate(ins.cancl_effective_date) : null,
          car.bus_undeliverable_mail || null,
          nowUtc,
          nowUtc,
          hash,
          r2Key
        )
      );
    }

    for (const part of chunk(stmts, 50)) {
      await env.DB.batch(part);
    }

    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO harvest_runs (run_id, started_at, finished_at, source, records_fetched, records_upserted, r2_key, payload_sha256, status, error)
       VALUES (?, ?, ?, 'fmcsa_motus', ?, ?, ?, ?, 'ok', NULL)`
    )
      .bind(runId, startedAt, finishedAt, rawEvents.length, stmts.length, r2Key, hash)
      .run();

    return { ok: true, run_id: runId, fetched: rawEvents.length, upserted: stmts.length, r2_key: r2Key, sha256: hash };
  } catch (err) {
    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO harvest_runs (run_id, started_at, finished_at, source, records_fetched, records_upserted, r2_key, payload_sha256, status, error)
       VALUES (?, ?, ?, 'fmcsa_motus', 0, 0, NULL, NULL, 'error', ?)`
    )
      .bind(runId, startedAt, finishedAt, String(err?.message || err))
      .run();
    return { ok: false, run_id: runId, error: String(err?.message || err) };
  }
}

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim() : null;
}

function xmlNum(xml, tag) {
  const raw = xmlTag(xml, tag);
  if (!raw) return null;
  const n = Number(raw.replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function decodeXmlEntities(s) {
  if (!s) return null;
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'");
}

async function harvestFormD(env, maxNew = 25) {
  const startedAt = new Date().toISOString();
  const runId = `formd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const startdt = ymdIso(2);
    const enddt = ymdIso(0);
    const idxUrl = `https://efts.sec.gov/LATEST/search-index?forms=D,D/A&dateRange=custom&startdt=${startdt}&enddt=${enddt}`;
    const idxRes = await fetch(idxUrl, {
      headers: { "user-agent": SEC_UA, accept: "application/json" },
    });
    if (!idxRes.ok) throw new Error(`SEC EFTS HTTP ${idxRes.status}`);
    const idxText = await idxRes.text();
    const idxData = JSON.parse(idxText);
    const hits = idxData?.hits?.hits || [];

    const existingRows = await env.DB.prepare(
      `SELECT accession_no FROM form_d_filings WHERE file_date >= ?`
    )
      .bind(startdt)
      .all();
    const existingSet = new Set((existingRows.results || []).map((r) => r.accession_no));

    const toFetch = [];
    for (const h of hits) {
      const src = h._source || {};
      const adsh = src.adsh;
      const ciks = src.ciks || [];
      if (!adsh || !ciks.length || existingSet.has(adsh)) continue;
      toFetch.push({
        accession_no: adsh,
        cik: String(Number(ciks[0])),
        file_date: src.file_date || enddt,
        form_type: src.form || "D",
        fallback_name: (src.display_names && src.display_names[0]) || "Unknown Issuer",
      });
      if (toFetch.length >= maxNew) break;
    }

    const { hash, r2Key } = await archiveBlob(env, "form-d-index", idxText);
    const nowUtc = new Date().toISOString();
    const stmts = [];

    for (const item of toFetch) {
      const adshClean = item.accession_no.replace(/-/g, "");
      const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${item.cik}/${adshClean}/primary_doc.xml`;
      try {
        const xmlRes = await fetch(xmlUrl, {
          headers: { "user-agent": SEC_UA, accept: "application/xml,text/xml" },
        });
        if (!xmlRes.ok) continue;
        const xml = await xmlRes.text();
        const xmlHash = await sha256Hex(xml);

        const entityName = decodeXmlEntities(xmlTag(xml, "entityName")) || item.fallback_name;
        const entityType = decodeXmlEntities(xmlTag(xml, "entityType"));
        const state = decodeXmlEntities(xmlTag(xml, "stateOrCountryDescription")) || decodeXmlEntities(xmlTag(xml, "stateOrCountry"));
        const city = decodeXmlEntities(xmlTag(xml, "city"));
        const industry = decodeXmlEntities(xmlTag(xml, "industryGroupType")) || "Other";
        const totalOffering = xmlNum(xml, "totalOfferingAmount");
        const totalSold = xmlNum(xml, "totalAmountSold");
        const minInvest = xmlNum(xml, "minimumInvestmentAccepted");
        const firstSale = xmlTag(xml, "dateOfFirstSale") ? xmlTag(xmlTag(xml, "dateOfFirstSale"), "value") || xmlTag(xml, "dateOfFirstSale") : null;
        const relBlock = xmlTag(xml, "relatedPersonInfo");
        let leadPerson = null;
        if (relBlock) {
          const fn = decodeXmlEntities(xmlTag(relBlock, "firstName")) || "";
          const ln = decodeXmlEntities(xmlTag(relBlock, "lastName")) || "";
          leadPerson = `${fn} ${ln}`.trim() || null;
        }
        const hasSalesComp = /<recipientName>/.test(xml) ? 1 : 0;

        stmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO form_d_filings (
              accession_no, cik, file_date, form_type, entity_name, entity_type, state, city,
              industry_group, total_offering_usd, total_sold_usd, min_investment_usd,
              first_sale_date, lead_related_person, has_sales_comp, edgar_url,
              first_observed_utc, source_sha256, r2_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            item.accession_no,
            item.cik,
            item.file_date,
            item.form_type,
            entityName,
            entityType,
            state,
            city,
            industry,
            totalOffering,
            totalSold,
            minInvest,
            firstSale && /^\d{4}-\d{2}-\d{2}$/.test(firstSale) ? firstSale : null,
            leadPerson,
            hasSalesComp,
            xmlUrl,
            nowUtc,
            xmlHash,
            r2Key
          )
        );
      } catch {
        // skip individual malformed XML without failing whole harvest
      }
    }

    if (stmts.length > 0) {
      await env.DB.batch(stmts);
    }

    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO harvest_runs (run_id, started_at, finished_at, source, records_fetched, records_upserted, r2_key, payload_sha256, status, error)
       VALUES (?, ?, ?, 'sec_form_d', ?, ?, ?, ?, 'ok', NULL)`
    )
      .bind(runId, startedAt, finishedAt, hits.length, stmts.length, r2Key, hash)
      .run();

    return { ok: true, run_id: runId, index_hits: hits.length, parsed_new: stmts.length, r2_key: r2Key, sha256: hash };
  } catch (err) {
    const finishedAt = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO harvest_runs (run_id, started_at, finished_at, source, records_fetched, records_upserted, r2_key, payload_sha256, status, error)
       VALUES (?, ?, ?, 'sec_form_d', 0, 0, NULL, NULL, 'error', ?)`
    )
      .bind(runId, startedAt, finishedAt, String(err?.message || err))
      .run();
    return { ok: false, run_id: runId, error: String(err?.message || err) };
  }
}

async function liveLookupDot(usdot) {
  const clean = String(usdot || "").replace(/[^0-9]/g, "");
  if (!clean || clean.length > 10) return null;
  const [census, carrier, revokes, insHist, activeIns] = await Promise.all([
    socrataFetch("az4n-8mr2", {
      $select: "dot_number,legal_name,dba_name,phy_street,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind,classdef,mcs150_date",
      $where: `dot_number = '${clean}'`,
      $limit: "5",
    }).catch(() => []),
    socrataFetch("inys-ebih", {
      $where: `usdot_number = '${clean}'`,
      $limit: "10",
    }).catch(() => []),
    socrataFetch("e67p-xyd5", {
      $where: `usdot_number = '${clean}'`,
      $order: "order1_serve_date DESC",
      $limit: "10",
    }).catch(() => []),
    socrataFetch("3uet-3z4i", {
      $where: `usdot_number = '${clean}'`,
      $order: "cancl_effective_date DESC",
      $limit: "10",
    }).catch(() => []),
    socrataFetch("x96h-evps", {
      $where: `usdot_number = '${clean}'`,
      $limit: "10",
    }).catch(() => []),
  ]);

  if (!census.length && !carrier.length && !revokes.length && !activeIns.length) {
    return { found: false, usdot_number: clean };
  }
  return {
    found: true,
    usdot_number: clean,
    queried_utc: new Date().toISOString(),
    source: "US DOT FMCSA MOTUS Open Data (data.transportation.gov)",
    census: census[0] || null,
    authorities: carrier,
    active_insurance: activeIns,
    pending_or_recent_suspensions: revokes,
    insurance_history: insHist,
  };
}

async function checkRateLimit(env, key, maxHits = 12, windowSec = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const resetAt = now + windowSec;
  await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, hits, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       hits = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.hits + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END`
  )
    .bind(key, resetAt, now, now, resetAt)
    .run();
  const row = await env.DB.prepare(`SELECT hits FROM rate_limits WHERE bucket_key = ?`).bind(key).first();
  return (row?.hits || 0) <= maxHits;
}

function layout(title, description, bodyHtml, activeNav = "home") {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escHtml(title)}</title>
  <meta name="description" content="${escHtml(description)}" />
  <style>
    :root { --bg:#090d16; --surface:#111827; --surface2:#172033; --border:#243047; --ink:#f1f5f9; --muted:#94a3b8; --accent:#38bdf8; --ok:#10b981; --warn:#f59e0b; --danger:#f43f5e; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    a { color:var(--accent); text-decoration:none; }
    a:hover { text-decoration:underline; }
    header { border-bottom:1px solid var(--border); background:#0c1220; position:sticky; top:0; z-index:10; }
    .wrap { max-width:1160px; margin:0 auto; padding:0 20px; }
    nav { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; padding:14px 0; }
    .brand { font-weight:700; letter-spacing:0.03em; color:#fff; font-size:15px; }
    .navlinks { display:flex; flex-wrap:wrap; gap:16px; font-size:14px; }
    .navlinks a.active { color:#fff; font-weight:600; border-bottom:2px solid var(--accent); padding-bottom:2px; }
    main { padding:28px 0 60px; }
    h1 { font-size:28px; line-height:1.2; margin:0 0 10px; }
    h2 { font-size:20px; margin:28px 0 12px; }
    h3 { font-size:16px; margin:0 0 6px; }
    p.lead { color:var(--muted); max-width:780px; margin:0 0 22px; font-size:16px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:14px; margin-bottom:22px; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:10px; padding:18px; }
    .kpi { font-size:28px; font-weight:700; margin:4px 0; }
    .muted { color:var(--muted); font-size:13px; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; background:var(--surface2); border:1px solid var(--border); }
    .pill.danger { color:#fda4af; border-color:#881337; background:#4c0519; }
    .pill.ok { color:#6ee7b7; border-color:#065f46; background:#022c22; }
    .pill.warn { color:#fcd34d; border-color:#78350f; background:#451a03; }
    table { width:100%; border-collapse:collapse; font-size:13.5px; background:var(--surface); border:1px solid var(--border); border-radius:8px; overflow:hidden; }
    th, td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--border); vertical-align:top; }
    th { background:var(--surface2); color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:0.04em; }
    tr:last-child td { border-bottom:none; }
    .scroll { overflow-x:auto; border-radius:8px; }
    .btn { display:inline-block; background:var(--accent); color:#06121f; font-weight:700; padding:9px 15px; border-radius:7px; border:none; cursor:pointer; font-size:14px; }
    .btn.secondary { background:var(--surface2); color:var(--ink); border:1px solid var(--border); }
    .btn:hover { opacity:0.92; text-decoration:none; }
    form.inline { display:flex; flex-wrap:wrap; gap:8px; margin:14px 0 20px; }
    input, select, textarea { background:#0b1220; color:var(--ink); border:1px solid var(--border); border-radius:7px; padding:9px 12px; font:inherit; }
    .form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; }
    footer { border-top:1px solid var(--border); padding:24px 0; color:var(--muted); font-size:13px; }
    code { background:var(--surface2); padding:2px 6px; border-radius:4px; font-size:12.5px; }
  </style>
</head>
<body>
<header>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">DWS PUBLIC SIGNALS</a>
      <div class="navlinks">
        <a href="/" class="${activeNav === "home" ? "active" : ""}">Overview &amp; Offers</a>
        <a href="/motus" class="${activeNav === "motus" ? "active" : ""}">FMCSA MOTUS Feed</a>
        <a href="/form-d" class="${activeNav === "formd" ? "active" : ""}">SEC Form D Feed</a>
        <a href="/api/status">JSON Status</a>
        <a href="/llms.txt">MCP / llms.txt</a>
      </div>
    </nav>
  </div>
</header>
<main class="wrap">${bodyHtml}</main>
<footer>
  <div class="wrap">
    Operated by DWS Offshore Fund / Ultiwrite. 100% official US federal public-record feeds (US DOT FMCSA MOTUS &amp; US SEC EDGAR), archived with SHA-256 receipts every 6 hours. Bulk exports omit personal contact numbers/emails for TCPA/DNC hygiene. Not a consumer reporting agency; do not use for FCRA-regulated personal credit, insurance, employment, or housing eligibility decisions.
  </div>
</footer>
</body>
</html>`;
}

async function getStats(env) {
  const [mCount, fCount, mSusp, mAuth, lastRuns] = await Promise.all([
    env.DB.prepare(`SELECT count(*) AS c, max(event_date) AS max_d FROM motus_events`).first(),
    env.DB.prepare(`SELECT count(*) AS c, max(file_date) AS max_d, sum(COALESCE(total_offering_usd, 0)) AS sum_usd FROM form_d_filings`).first(),
    env.DB.prepare(`SELECT count(*) AS c FROM motus_events WHERE event_type = 'suspension_notice'`).first(),
    env.DB.prepare(`SELECT count(*) AS c FROM motus_events WHERE event_type = 'new_authority'`).first(),
    env.DB.prepare(`SELECT source, finished_at, records_upserted, payload_sha256, status FROM harvest_runs ORDER BY started_at DESC LIMIT 6`).all(),
  ]);
  return {
    motus_total: mCount?.c || 0,
    motus_latest_date: mCount?.max_d || null,
    motus_suspensions: mSusp?.c || 0,
    motus_new_authorities: mAuth?.c || 0,
    formd_total: fCount?.c || 0,
    formd_latest_date: fCount?.max_d || null,
    formd_total_offering_usd: fCount?.sum_usd || 0,
    recent_runs: lastRuns?.results || [],
  };
}

async function handleMcp(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const id = body?.id ?? null;
  const method = body?.method;

  if (method === "initialize") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "dws-public-signals", version: SERVICE_VERSION },
      },
    });
  }

  if (method === "tools/list") {
    return jsonResp({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "lookup_usdot_motus",
            description: "Live lookup of a US motor carrier's post-L&I FMCSA MOTUS operating authority, active insurance policies, pending BMC-35 cancellations, and involuntary suspension notices by USDOT number.",
            inputSchema: {
              type: "object",
              properties: { usdot: { type: "string", description: "Numeric USDOT number (e.g. 2792286)" } },
              required: ["usdot"],
            },
          },
          {
            name: "query_motus_events",
            description: "Query archived longitudinal FMCSA MOTUS involuntary insurance-cancellation suspension notices and newly granted motor carrier operating authorities.",
            inputSchema: {
              type: "object",
              properties: {
                event_type: { type: "string", enum: ["suspension_notice", "new_authority"] },
                state: { type: "string", description: "2-letter US state code (e.g. TX, CA, FL)" },
                min_power_units: { type: "integer", description: "Minimum fleet truck/power unit count" },
                limit: { type: "integer", default: 20, maximum: 100 },
              },
            },
          },
          {
            name: "query_form_d_filings",
            description: "Query parsed daily SEC EDGAR Form D / D/A private capital offerings with offering dollar size, amount sold, industry group, state, and executive officer.",
            inputSchema: {
              type: "object",
              properties: {
                state: { type: "string", description: "State name or code (e.g. TEXAS, CALIFORNIA)" },
                industry: { type: "string", description: "Industry group substring (e.g. Technology, Real Estate, Pooled)" },
                min_offering_usd: { type: "number", description: "Minimum total offering amount in USD" },
                limit: { type: "integer", default: 20, maximum: 100 },
              },
            },
          },
          {
            name: "get_archive_status",
            description: "Return live telemetry, SHA-256 harvest receipts, and coverage counts for DWS Public Signals.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
  }

  if (method === "tools/call") {
    const name = body?.params?.name;
    const args = body?.params?.arguments || {};
    if (name === "lookup_usdot_motus") {
      const data = await liveLookupDot(args.usdot);
      return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] } });
    }
    if (name === "query_motus_events") {
      const conds = [];
      const binds = [];
      if (args.event_type) { conds.push("event_type = ?"); binds.push(args.event_type); }
      if (args.state) { conds.push("UPPER(phy_state) = UPPER(?)"); binds.push(String(args.state).trim()); }
      if (Number.isFinite(Number(args.min_power_units))) { conds.push("COALESCE(power_units, 0) >= ?"); binds.push(Number(args.min_power_units)); }
      const lim = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = await env.DB.prepare(
        `SELECT event_type, usdot_number, docket_number, legal_name, event_date, effective_date, phy_city, phy_state, power_units, add_date, min_cov_amount, incumbent_insurer, cancl_effective_date, first_observed_utc, source_sha256
         FROM motus_events ${where} ORDER BY event_date DESC, COALESCE(power_units, 0) DESC LIMIT ?`
      ).bind(...binds, lim).all();
      return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ count: rows.results.length, rows: rows.results }, null, 2) }] } });
    }
    if (name === "query_form_d_filings") {
      const conds = [];
      const binds = [];
      if (args.state) { conds.push("UPPER(state) LIKE UPPER(?)"); binds.push(`%${String(args.state).trim()}%`); }
      if (args.industry) { conds.push("UPPER(industry_group) LIKE UPPER(?)"); binds.push(`%${String(args.industry).trim()}%`); }
      if (Number.isFinite(Number(args.min_offering_usd))) { conds.push("COALESCE(total_offering_usd, 0) >= ?"); binds.push(Number(args.min_offering_usd)); }
      const lim = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = await env.DB.prepare(
        `SELECT accession_no, cik, file_date, form_type, entity_name, state, city, industry_group, total_offering_usd, total_sold_usd, min_investment_usd, lead_related_person, has_sales_comp, edgar_url
         FROM form_d_filings ${where} ORDER BY file_date DESC, COALESCE(total_offering_usd, 0) DESC LIMIT ?`
      ).bind(...binds, lim).all();
      return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ count: rows.results.length, rows: rows.results }, null, 2) }] } });
    }
    if (name === "get_archive_status") {
      const stats = await getStats(env);
      return jsonResp({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }] } });
    }
    return jsonResp({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } }, 404);
  }

  return jsonResp({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported method: ${method}` } }, 400);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      Promise.all([harvestMotus(env), harvestFormD(env, 25)])
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Authenticated harvest trigger (secret-protected)
    if (path === "/api/harvest" && request.method === "POST") {
      const auth = request.headers.get("authorization") || "";
      const expected = env.HARVEST_SECRET ? `Bearer ${env.HARVEST_SECRET}` : null;
      if (!expected || auth !== expected) {
        return jsonResp({ ok: false, error: "unauthorized" }, 401);
      }
      const source = url.searchParams.get("source") || "all";
      const out = {};
      if (source === "all" || source === "motus") out.motus = await harvestMotus(env);
      if (source === "all" || source === "formd") out.formd = await harvestFormD(env, 25);
      return jsonResp({ ok: true, results: out });
    }

    // 1b. Atomic one-time initial empty-DB bootstrap (hardcoded official US DOT & SEC URLs only; permanently locks after first run)
    if (path === "/api/bootstrap" && request.method === "POST") {
      const lock = await env.DB.prepare(
        `INSERT OR IGNORE INTO rate_limits (bucket_key, hits, reset_at) VALUES ('bootstrap_v1_done', 1, 9999999999)`
      ).run();
      if (!lock.meta || lock.meta.changes === 0) {
        return jsonResp({ ok: false, error: "already_bootstrapped" }, 409);
      }
      const [motus, formd] = await Promise.all([harvestMotus(env), harvestFormD(env, 25)]);
      return jsonResp({ ok: true, bootstrapped: true, motus, formd });
    }

    // 2. MCP JSON-RPC 2.0 endpoint
    if (path === "/mcp") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "content-type",
          },
        });
      }
      if (request.method === "POST") return handleMcp(request, env);
      return jsonResp({
        service: "dws-public-signals-mcp",
        protocol: "JSON-RPC 2.0 MCP",
        endpoint: `${url.origin}/mcp`,
        tools: ["lookup_usdot_motus", "query_motus_events", "query_form_d_filings", "get_archive_status"],
      });
    }

    // 3. Machine-readable status
    if (path === "/api/status") {
      const stats = await getStats(env);
      return jsonResp({
        ok: true,
        service: "dws-public-signals",
        version: SERVICE_VERSION,
        owner: "DWS Offshore Fund / Ultiwrite",
        as_of_utc: new Date().toISOString(),
        cron: "15 */6 * * *",
        realized_cash_revenue_usd: 0,
        streams: {
          fmcsa_motus: {
            total_events: stats.motus_total,
            suspension_notices: stats.motus_suspensions,
            new_authorities: stats.motus_new_authorities,
            latest_event_date: stats.motus_latest_date,
          },
          sec_form_d: {
            total_filings: stats.formd_total,
            latest_file_date: stats.formd_latest_date,
            archived_offering_volume_usd: stats.formd_total_offering_usd,
          },
        },
        recent_harvest_runs: stats.recent_runs,
      });
    }

    // 4. Live CSV & JSON samples (FMCSA MOTUS)
    if (path === "/api/motus/sample.json" || path === "/api/motus/sample.csv") {
      const state = (url.searchParams.get("state") || "").trim().toUpperCase();
      const type = (url.searchParams.get("type") || "").trim();
      const conds = [];
      const binds = [];
      if (state && /^[A-Z]{2}$/.test(state)) { conds.push("phy_state = ?"); binds.push(state); }
      if (type === "suspension_notice" || type === "new_authority") { conds.push("event_type = ?"); binds.push(type); }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = (
        await env.DB.prepare(
          `SELECT event_type, usdot_number, docket_number, legal_name, op_auth_type, event_date, effective_date, event_desc,
                  phy_city, phy_state, phy_zip, power_units, total_drivers, add_date, hm_ind,
                  min_cov_amount, bipd_file, incumbent_insurer, cancl_effective_date, undeliverable_mail, first_observed_utc, source_sha256
           FROM motus_events ${where} ORDER BY event_date DESC, COALESCE(power_units, 0) DESC LIMIT 50`
        ).bind(...binds).all()
      ).results;

      if (path.endsWith(".json")) {
        return jsonResp({
          notice: "Official US DOT FMCSA MOTUS public-record extract. Bulk export omits personal phone/email for TCPA hygiene. Not for FCRA-regulated personal eligibility decisions.",
          generated_utc: new Date().toISOString(),
          count: rows.length,
          rows,
        });
      }
      const cols = [
        "event_type","usdot_number","docket_number","legal_name","op_auth_type","event_date","effective_date",
        "event_desc","phy_city","phy_state","phy_zip","power_units","total_drivers","add_date","hm_ind",
        "min_cov_amount","bipd_file","incumbent_insurer","cancl_effective_date","undeliverable_mail","first_observed_utc","source_sha256"
      ];
      const lines = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))];
      return new Response(lines.join("\n"), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="dws-fmcsa-motus-sample-${ymdIso(0)}.csv"`,
        },
      });
    }

    // 5. Live CSV & JSON samples (SEC Form D)
    if (path === "/api/form-d/sample.json" || path === "/api/form-d/sample.csv") {
      const state = (url.searchParams.get("state") || "").trim();
      const industry = (url.searchParams.get("industry") || "").trim();
      const conds = [];
      const binds = [];
      if (state) { conds.push("UPPER(state) LIKE UPPER(?)"); binds.push(`%${state}%`); }
      if (industry) { conds.push("UPPER(industry_group) LIKE UPPER(?)"); binds.push(`%${industry}%`); }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = (
        await env.DB.prepare(
          `SELECT accession_no, cik, file_date, form_type, entity_name, entity_type, state, city, industry_group,
                  total_offering_usd, total_sold_usd, min_investment_usd, first_sale_date, lead_related_person, has_sales_comp, edgar_url, first_observed_utc, source_sha256
           FROM form_d_filings ${where} ORDER BY file_date DESC, COALESCE(total_offering_usd, 0) DESC LIMIT 50`
        ).bind(...binds).all()
      ).results;

      if (path.endsWith(".json")) {
        return jsonResp({
          notice: "Official US SEC EDGAR Form D public filing extract parsed from primary_doc.xml.",
          generated_utc: new Date().toISOString(),
          count: rows.length,
          rows,
        });
      }
      const cols = [
        "accession_no","cik","file_date","form_type","entity_name","entity_type","state","city","industry_group",
        "total_offering_usd","total_sold_usd","min_investment_usd","first_sale_date","lead_related_person","has_sales_comp","edgar_url","first_observed_utc","source_sha256"
      ];
      const lines = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))];
      return new Response(lines.join("\n"), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="dws-sec-formd-sample-${ymdIso(0)}.csv"`,
        },
      });
    }

    // 6. Live USDOT JSON API
    if (path.startsWith("/api/dot/")) {
      const usdot = path.slice("/api/dot/".length);
      const data = await liveLookupDot(usdot);
      if (!data) return jsonResp({ ok: false, error: "invalid_usdot" }, 400);
      return jsonResp(data, data.found ? 200 : 404);
    }

    // 7. Commercial Order / Custom Data Extract Request (Rate-limited D1 capture)
    if (path === "/api/order" && request.method === "POST") {
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      const allowed = await checkRateLimit(env, `order:${ip}`, 10, 3600);
      if (!allowed) return jsonResp({ ok: false, error: "rate_limited" }, 429);

      const ct = request.headers.get("content-type") || "";
      let payload = {};
      if (ct.includes("application/json")) {
        payload = await request.json().catch(() => ({}));
      } else {
        const fd = await request.formData();
        for (const [k, v] of fd.entries()) payload[k] = String(v);
      }

      const sku = String(payload.product_sku || "").trim();
      const email = String(payload.buyer_email || "").trim();
      const company = String(payload.company || "").trim().slice(0, 160);
      const filterSpec = typeof payload.filter_spec === "string" ? payload.filter_spec.trim().slice(0, 500) : "";
      const notes = String(payload.notes || "").trim().slice(0, 1000);

      if (!ALLOWED_SKUS.has(sku) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return jsonResp({ ok: false, error: "invalid_order_fields" }, 400);
      }
      if (sku === "custom-backfill-extract-49" && !filterSpec) {
        return jsonResp({
          ok: false,
          error: "backfill_scope_required",
          message: "Specify the feed, date range, and filter or identifier for the extract.",
        }, 400);
      }
      const orderId = `ORD-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
      await env.DB.prepare(
        `INSERT INTO buyer_orders (order_id, created_at, product_sku, buyer_email, company, filter_spec, notes, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'requested')`
      )
        .bind(orderId, new Date().toISOString(), sku, email, company, filterSpec, notes)
        .run();

      if (!ct.includes("application/json")) {
        return htmlResp(
          layout(
            "Order Request Recorded — DWS Public Signals",
            "Order request confirmation",
            `<div class="card">
              <span class="pill ok">ORDER REQUEST RECORDED</span>
              <h1 style="margin-top:10px">Request ID: <code>${escHtml(orderId)}</code></h1>
              <p>We recorded your request for <strong>${escHtml(sku)}</strong> for <code>${escHtml(email)}</code>. No payment has been charged yet. You will receive a verified sample confirmation and Stripe invoice/checkout link within 1 business day.</p>
              <p><a class="btn" href="/">Return to Live Feeds</a></p>
            </div>`
          )
        );
      }
      return jsonResp({ ok: true, order_id: orderId, status: "requested" }, 201);
    }

    // 8. Programmatic Search-Indexable USDOT Lookup Page (/dot/:usdot)
    if (path.startsWith("/dot/")) {
      const usdot = path.slice("/dot/".length).replace(/[^0-9]/g, "");
      if (!usdot) return Response.redirect(`${url.origin}/motus`, 302);
      const data = await liveLookupDot(usdot);
      if (!data || !data.found) {
        return htmlResp(
          layout(
            `USDOT ${usdot} Not Found — Post-L&I FMCSA MOTUS Lookup`,
            `Live FMCSA MOTUS insurance and authority status lookup for USDOT ${usdot}`,
            `<div class="card"><h1>USDOT ${escHtml(usdot)} — No Active MOTUS Record Found</h1>
             <p class="muted">Queried live US DOT FMCSA MOTUS datasets (az4n-8mr2, inys-ebih, e67p-xyd5, x96h-evps) at ${escHtml(new Date().toISOString())}.</p>
             <p><a class="btn" href="/motus">Search Another USDOT</a></p></div>`,
            "motus"
          ),
          404
        );
      }
      const c = data.census || {};
      const name = c.legal_name || data.authorities?.[0]?.legal_name || `USDOT ${usdot}`;
      const body = `
        <span class="pill ok">LIVE FMCSA MOTUS LOOKUP (POST-L&amp;I)</span>
        <h1 style="margin-top:10px">${escHtml(name)} — USDOT ${escHtml(usdot)}</h1>
        <p class="lead">Live federal operating authority, fleet census, active BIPD insurance policies, and 30-day involuntary suspension notices directly from US DOT MOTUS datasets (replacing retired <code>li-public.fmcsa.dot.gov</code>).</p>
        <div class="grid">
          <div class="card"><div class="muted">Location</div><div class="kpi" style="font-size:20px">${escHtml([c.phy_city, c.phy_state, c.phy_zip].filter(Boolean).join(", ") || "N/A")}</div><div class="muted">${escHtml(c.classdef || "")}</div></div>
          <div class="card"><div class="muted">Fleet &amp; Drivers</div><div class="kpi">${escHtml(c.power_units ?? "—")} units</div><div class="muted">${escHtml(c.total_drivers ?? "—")} drivers · Added ${escHtml(fmtCompactDate(c.add_date) || "—")}</div></div>
          <div class="card"><div class="muted">Pending / Recent Suspensions</div><div class="kpi">${data.pending_or_recent_suspensions.length}</div><div class="muted">${data.pending_or_recent_suspensions[0] ? `Effective ${escHtml(fmtCompactDate(data.pending_or_recent_suspensions[0].order1_effective_date))}` : "None in active notice table"}</div></div>
          <div class="card"><div class="muted">Active Insurance Filings</div><div class="kpi">${data.active_insurance.length}</div><div class="muted">Queried ${escHtml(data.queried_utc.slice(0, 19))}Z</div></div>
        </div>
        <h2>Operating Authority Records (Motus Carrier)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Docket</th><th>Authority Type</th><th>Status</th><th>Required BIPD</th><th>BIPD on File</th><th>Cargo / Bond Req</th></tr></thead>
          <tbody>${(data.authorities.length ? data.authorities : [{}]).map((a) => `<tr>
            <td><code>${escHtml(a.docket_number || "—")}</code></td>
            <td>${escHtml(a.op_auth_type || "—")}</td>
            <td>${escHtml(a.op_auth_status || "—")}</td>
            <td>${a.min_cov_amount ? `$${Number(a.min_cov_amount).toLocaleString()}` : "—"}</td>
            <td>${a.bipd_file ? `$${Number(a.bipd_file).toLocaleString()}` : "—"}</td>
            <td>Cargo: ${escHtml(a.cargo_req || "—")} / Bond: ${escHtml(a.bond_req || "—")}</td>
          </tr>`).join("")}</tbody>
        </table></div>
        <h2>Involuntary Suspension / Revocation Notices (Motus RevokeSuspend)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Docket</th><th>Notice Type</th><th>Served</th><th>Effective Suspension Date</th></tr></thead>
          <tbody>${data.pending_or_recent_suspensions.length ? data.pending_or_recent_suspensions.map((r) => `<tr>
            <td><code>${escHtml(r.docket_number || "—")}</code></td>
            <td><span class="pill danger">${escHtml(r.order1_type_desc || "Suspension Notice")}</span></td>
            <td>${escHtml(fmtCompactDate(r.order1_serve_date))}</td>
            <td><strong>${escHtml(fmtCompactDate(r.order1_effective_date))}</strong></td>
          </tr>`).join("") : `<tr><td colspan="4" class="muted">No active suspension/revocation notices currently listed in Motus RevokeSuspend.</td></tr>`}</tbody>
        </table></div>
        <h2>Insurance Filing History &amp; Incumbent Insurers (Motus InsHist)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Form</th><th>Type</th><th>Insurer</th><th>Policy #</th><th>Coverage</th><th>Effective</th><th>Cancel Effective</th></tr></thead>
          <tbody>${data.insurance_history.length ? data.insurance_history.map((i) => `<tr>
            <td><code>${escHtml(i.ins_form_code || "—")}</code></td>
            <td>${escHtml(i.ins_type_desc || "—")}</td>
            <td>${escHtml(i.insurance_company_name || "—")}</td>
            <td><code>${escHtml(i.policy_no || "—")}</code></td>
            <td>${i.max_cov_amount ? `$${Number(i.max_cov_amount).toLocaleString()}` : "—"}</td>
            <td>${escHtml(fmtCompactDate(i.effective_date))}</td>
            <td>${escHtml(fmtCompactDate(i.cancl_effective_date) || "—")}</td>
          </tr>`).join("") : `<tr><td colspan="7" class="muted">No historical cancellation records returned.</td></tr>`}</tbody>
        </table></div>
        <div class="card" style="margin-top:24px">
          <h3>Need all 50 states delivered as a clean CSV every morning?</h3>
          <p class="muted">Our FMCSA MOTUS Daily Event Feed delivers every new involuntary insurance-cancellation notice, 30-day effective deadline, fleet size, carrier age, and incumbent insurer in one verified CSV ($79/mo) or JSON API.</p>
          <a class="btn" href="/#order">Request Daily Feed ($79/mo)</a>
          <a class="btn secondary" style="margin-left:8px" href="/api/dot/${escHtml(usdot)}">View Raw JSON</a>
        </div>`;
      return htmlResp(
        layout(`${name} (USDOT ${usdot}) — FMCSA MOTUS Insurance & Authority Lookup`, `Live post-L&I FMCSA MOTUS insurance, suspension notices, and authority status for ${name} (USDOT ${usdot}).`, body, "motus")
      );
    }

    // 9. FMCSA MOTUS Interactive Feed Page (/motus)
    if (path === "/motus") {
      const dotQuery = (url.searchParams.get("dot") || "").replace(/[^0-9]/g, "");
      if (dotQuery) return Response.redirect(`${url.origin}/dot/${dotQuery}`, 302);
      const state = (url.searchParams.get("state") || "").trim().toUpperCase();
      const type = (url.searchParams.get("type") || "").trim();
      const conds = [];
      const binds = [];
      if (state && /^[A-Z]{2}$/.test(state)) { conds.push("phy_state = ?"); binds.push(state); }
      if (type === "suspension_notice" || type === "new_authority") { conds.push("event_type = ?"); binds.push(type); }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = (
        await env.DB.prepare(
          `SELECT * FROM motus_events ${where} ORDER BY event_date DESC, COALESCE(power_units, 0) DESC LIMIT 60`
        ).bind(...binds).all()
      ).results;

      const body = `
        <span class="pill warn">LIVE POST-L&amp;I MOTUS EVENT ARCHIVE</span>
        <h1 style="margin-top:10px">FMCSA MOTUS Insurance Suspensions &amp; New Operating Authorities</h1>
        <p class="lead">Legacy <code>li-public.fmcsa.dot.gov</code> shut down May 14, 2026. We archive official US DOT MOTUS datasets every 6 hours, joining 30-day involuntary suspension notices and newly active authorities with Company Census fleet size, carrier age, and incumbent insurer history.</p>
        <div class="card">
          <h3>Instant Live USDOT Lookup (Any of 2M+ Carriers)</h3>
          <form class="inline" method="GET" action="/motus">
            <input name="dot" placeholder="Enter USDOT # (e.g. 2792286)" pattern="[0-9]+" required />
            <button class="btn" type="submit">Lookup Live MOTUS Record</button>
          </form>
          <form class="inline" method="GET" action="/motus" style="margin-top:6px">
            <input name="state" placeholder="Filter State (e.g. TX)" value="${escHtml(state)}" maxlength="2" style="width:150px" />
            <select name="type">
              <option value="">All Event Types</option>
              <option value="suspension_notice" ${type === "suspension_notice" ? "selected" : ""}>Involuntary Suspension Notices (30-Day Clock)</option>
              <option value="new_authority" ${type === "new_authority" ? "selected" : ""}>Newly Granted Active Authorities</option>
            </select>
            <button class="btn secondary" type="submit">Filter Archive</button>
            <a class="btn secondary" href="/api/motus/sample.csv${state || type ? `?state=${encodeURIComponent(state)}&type=${encodeURIComponent(type)}` : ""}">Download Live CSV</a>
            <a class="btn secondary" href="/api/motus/sample.json${state || type ? `?state=${encodeURIComponent(state)}&type=${encodeURIComponent(type)}` : ""}">JSON</a>
          </form>
        </div>
        <h2>Latest Archived MOTUS Events (${rows.length} shown)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Date</th><th>Event</th><th>USDOT / MC</th><th>Carrier &amp; Location</th><th>Fleet</th><th>Incumbent Insurer / Required</th><th>Effective Date</th></tr></thead>
          <tbody>${rows.map((r) => `<tr>
            <td>${escHtml(r.event_date)}</td>
            <td><span class="pill ${r.event_type === "suspension_notice" ? "danger" : "ok"}">${r.event_type === "suspension_notice" ? "Suspension Notice" : "New Authority"}</span></td>
            <td><a href="/dot/${escHtml(r.usdot_number)}"><strong>${escHtml(r.usdot_number)}</strong></a><br><span class="muted">${escHtml(r.docket_number || "")}</span></td>
            <td><strong>${escHtml(r.legal_name || "(Pending Census Join)")}</strong><br><span class="muted">${escHtml([r.phy_city, r.phy_state, r.phy_zip].filter(Boolean).join(", "))}</span></td>
            <td>${r.power_units !== null ? `${escHtml(r.power_units)} trucks` : "—"}<br><span class="muted">${r.add_date ? `Est. ${escHtml(r.add_date.slice(0, 4))}` : ""}</span></td>
            <td>${escHtml(r.incumbent_insurer || "—")}<br><span class="muted">${r.min_cov_amount ? `Req: $${Number(r.min_cov_amount).toLocaleString()}` : ""}</span></td>
            <td><strong>${escHtml(r.effective_date || "—")}</strong></td>
          </tr>`).join("")}</tbody>
        </table></div>`;
      return htmlResp(layout("FMCSA MOTUS Insurance Suspension & New Authority Feed — DWS Public Signals", "Live post-L&I FMCSA MOTUS carrier insurance suspensions, 30-day cancellation deadlines, and new operating authorities joined with fleet size.", body, "motus"));
    }

    // 10. SEC Form D Interactive Feed Page (/form-d)
    if (path === "/form-d") {
      const state = (url.searchParams.get("state") || "").trim();
      const industry = (url.searchParams.get("industry") || "").trim();
      const conds = [];
      const binds = [];
      if (state) { conds.push("UPPER(state) LIKE UPPER(?)"); binds.push(`%${state}%`); }
      if (industry) { conds.push("UPPER(industry_group) LIKE UPPER(?)"); binds.push(`%${industry}%`); }
      const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
      const rows = (
        await env.DB.prepare(
          `SELECT * FROM form_d_filings ${where} ORDER BY file_date DESC, COALESCE(total_offering_usd, 0) DESC LIMIT 60`
        ).bind(...binds).all()
      ).results;

      const body = `
        <span class="pill ok">LIVE SEC EDGAR FORM D XML PARSER</span>
        <h1 style="margin-top:10px">SEC Form D Daily Private Capital Offerings &amp; New Funds</h1>
        <p class="lead">Parsed directly from official SEC EDGAR <code>primary_doc.xml</code> filings every 6 hours. Built for commercial D&amp;O insurance brokers, venture banks, fund administrators, CPAs, and institutional deal teams who need clean structured offering sizes, industries, and executive sponsors without manual EDGAR scraping.</p>
        <div class="card">
          <form class="inline" method="GET" action="/form-d">
            <input name="state" placeholder="State (e.g. TEXAS, CALIFORNIA)" value="${escHtml(state)}" />
            <input name="industry" placeholder="Industry (e.g. Technology, Real Estate)" value="${escHtml(industry)}" />
            <button class="btn" type="submit">Filter Filings</button>
            <a class="btn secondary" href="/api/form-d/sample.csv${state || industry ? `?state=${encodeURIComponent(state)}&industry=${encodeURIComponent(industry)}` : ""}">Download Live CSV</a>
            <a class="btn secondary" href="/api/form-d/sample.json${state || industry ? `?state=${encodeURIComponent(state)}&industry=${encodeURIComponent(industry)}` : ""}">JSON</a>
          </form>
        </div>
        <h2>Latest Archived Form D Filings (${rows.length} shown)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Filed</th><th>Form</th><th>Issuer &amp; Location</th><th>Industry</th><th>Offering Size</th><th>Sold So Far</th><th>Lead Officer / GP</th><th>Source</th></tr></thead>
          <tbody>${rows.map((r) => `<tr>
            <td>${escHtml(r.file_date)}</td>
            <td><span class="pill">${escHtml(r.form_type)}</span></td>
            <td><strong>${escHtml(r.entity_name)}</strong><br><span class="muted">${escHtml([r.city, r.state].filter(Boolean).join(", "))} · CIK ${escHtml(r.cik)}</span></td>
            <td>${escHtml(r.industry_group || "—")}</td>
            <td><strong>${escHtml(fmtUsd(r.total_offering_usd))}</strong></td>
            <td>${escHtml(fmtUsd(r.total_sold_usd))}</td>
            <td>${escHtml(r.lead_related_person || "—")}</td>
            <td><a href="${escHtml(r.edgar_url)}" target="_blank" rel="noopener">SEC XML</a></td>
          </tr>`).join("")}</tbody>
        </table></div>`;
      return htmlResp(layout("SEC Form D Daily Private Offerings Feed — DWS Public Signals", "Daily parsed SEC EDGAR Form D private capital raises, funds, and SPVs with offering dollar size, state, industry, and executive sponsors.", body, "formd"));
    }

    // 11. RSS Feeds, Sitemap, Robots, llms.txt
    if (path === "/feed/motus.xml") {
      const rows = (await env.DB.prepare(`SELECT * FROM motus_events ORDER BY event_date DESC, first_observed_utc DESC LIMIT 30`).all()).results;
      const items = rows.map((r) => `<item><title>${escHtml(`${r.event_type === "suspension_notice" ? "Suspension Notice" : "New Authority"}: ${r.legal_name || "USDOT " + r.usdot_number} (${r.phy_state || "US"})`)}</title><link>${url.origin}/dot/${escHtml(r.usdot_number)}</link><guid>${escHtml(r.event_key)}</guid><description>${escHtml(`${r.event_desc} | USDOT ${r.usdot_number} | ${r.docket_number || ""} | Effective ${r.effective_date || ""} | Units: ${r.power_units ?? "N/A"} | Insurer: ${r.incumbent_insurer || "N/A"}`)}</description></item>`).join("\n");
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>DWS FMCSA MOTUS Live Signal Tape</title><link>${url.origin}/motus</link><description>Post-L&amp;I FMCSA MOTUS insurance suspension notices and new operating authorities.</description>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
    }
    if (path === "/feed/form-d.xml") {
      const rows = (await env.DB.prepare(`SELECT * FROM form_d_filings ORDER BY file_date DESC, first_observed_utc DESC LIMIT 30`).all()).results;
      const items = rows.map((r) => `<item><title>${escHtml(`${r.entity_name} — ${r.form_type} (${fmtUsd(r.total_offering_usd)})`)}</title><link>${escHtml(r.edgar_url || `${url.origin}/form-d`)}</link><guid>${escHtml(r.accession_no)}</guid><description>${escHtml(`State: ${r.state || "N/A"} | Industry: ${r.industry_group || "N/A"} | Offering: ${fmtUsd(r.total_offering_usd)} | Sold: ${fmtUsd(r.total_sold_usd)} | Officer: ${r.lead_related_person || "N/A"}`)}</description></item>`).join("\n");
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>DWS SEC Form D Live Private Placement Tape</title><link>${url.origin}/form-d</link><description>Daily parsed SEC EDGAR Form D private capital filings.</description>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
    }
    if (path === "/robots.txt") {
      return new Response(`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (path === "/sitemap.xml") {
      const dots = (await env.DB.prepare(`SELECT DISTINCT usdot_number FROM motus_events ORDER BY event_date DESC LIMIT 200`).all()).results;
      const urls = ["/", "/motus", "/form-d", "/api/motus/sample.json", "/api/form-d/sample.json", ...dots.map((d) => `/dot/${d.usdot_number}`)];
      const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${url.origin}${u}</loc></url>`).join("")}</urlset>`;
      return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8" } });
    }
    if (path === "/llms.txt") {
      return new Response(
`# DWS Public Signals — Longitudinal Public-Record Commercial Intelligence
Owner: DWS Offshore Fund / Ultiwrite
Endpoint: ${url.origin}
MCP JSON-RPC 2.0: ${url.origin}/mcp

## Live Streams (Archived every 6 hours with SHA-256 R2 receipts)
1. FMCSA MOTUS Post-L&I Carrier Insurance Suspensions & New Authorities
   - Web Lookup: ${url.origin}/motus and ${url.origin}/dot/{usdot}
   - Live CSV Sample: ${url.origin}/api/motus/sample.csv
   - Live JSON Sample: ${url.origin}/api/motus/sample.json
   - RSS Feed: ${url.origin}/feed/motus.xml
2. SEC EDGAR Form D Daily Private Capital Offerings (XML-Parsed)
   - Web Explorer: ${url.origin}/form-d
   - Live CSV Sample: ${url.origin}/api/form-d/sample.csv
   - Live JSON Sample: ${url.origin}/api/form-d/sample.json
   - RSS Feed: ${url.origin}/feed/form-d.xml

## MCP Tools (POST ${url.origin}/mcp)
- lookup_usdot_motus(usdot)
- query_motus_events(event_type, state, min_power_units, limit)
- query_form_d_filings(state, industry, min_offering_usd, limit)
- get_archive_status()

## Commercial Offers
- FMCSA MOTUS Daily Event Feed (CSV + JSON): $79/month
- SEC Form D Daily Private Capital Feed (CSV + JSON): $99/month
- Custom State/Industry Backfill Extract (one-time): $49
- Institutional Longitudinal Archive License: Quoted
`,
        { headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    // 12. Home Page (/)
    if (path === "/") {
      const [stats, topMotus, topFormD] = await Promise.all([
        getStats(env),
        env.DB.prepare(`SELECT * FROM motus_events WHERE event_type = 'suspension_notice' ORDER BY event_date DESC, COALESCE(power_units, 0) DESC LIMIT 8`).all(),
        env.DB.prepare(`SELECT * FROM form_d_filings ORDER BY file_date DESC, COALESCE(total_offering_usd, 0) DESC LIMIT 8`).all(),
      ]);

      const body = `
        <span class="pill ok">LIVE LONGITUDINAL PUBLIC-RECORD ARCHIVE · UPDATED EVERY 6 HOURS</span>
        <h1 style="margin-top:10px">Perishable Federal Commercial Signals — Captured Before They Overwrite</h1>
        <p class="lead">Two high-intent commercial intelligence feeds built directly on official US federal open data, cryptographically archived with SHA-256 receipts every 6 hours. Free live samples and instant lookups below — zero guesswork, zero broken legacy L&amp;I tables.</p>

        <div class="grid">
          <div class="card">
            <div class="muted">FMCSA MOTUS Events Archived</div>
            <div class="kpi">${stats.motus_total.toLocaleString()}</div>
            <div class="muted">${stats.motus_suspensions} suspension notices · ${stats.motus_new_authorities} new authorities (latest ${escHtml(stats.motus_latest_date || "pending")})</div>
          </div>
          <div class="card">
            <div class="muted">SEC Form D Filings Parsed</div>
            <div class="kpi">${stats.formd_total.toLocaleString()}</div>
            <div class="muted">Latest ${escHtml(stats.formd_latest_date || "pending")} · ${escHtml(fmtUsd(stats.formd_total_offering_usd))} cumulative offering size</div>
          </div>
          <div class="card">
            <div class="muted">Instant Live USDOT Lookup</div>
            <form class="inline" method="GET" action="/motus" style="margin:8px 0 0">
              <input name="dot" placeholder="USDOT # (e.g. 2792286)" pattern="[0-9]+" required style="width:165px" />
              <button class="btn" type="submit">Check</button>
            </form>
          </div>
          <div class="card">
            <div class="muted">Agent &amp; API Access</div>
            <div class="kpi" style="font-size:18px"><code>POST /mcp</code></div>
            <div class="muted"><a href="/api/motus/sample.csv">MOTUS CSV</a> · <a href="/api/form-d/sample.csv">Form D CSV</a> · <a href="/llms.txt">llms.txt</a></div>
          </div>
        </div>

        <h2>Fixed-Price Commercial Deliverables</h2>
        <div class="grid">
          <div class="card">
            <span class="pill danger">TRUCKING INSURANCE &amp; FACTORING</span>
            <h3 style="margin-top:8px">FMCSA MOTUS Daily Event Feed</h3>
            <div class="kpi">$79<span class="muted">/month</span></div>
            <p class="muted">Every 30-day involuntary insurance-cancellation notice and newly active MC/USDOT authority across all 50 states, joined with fleet size (power units), carrier age, required BIPD, and incumbent insurer. Delivered daily as CSV + JSON.</p>
            <a class="btn" href="#order">Order Daily Feed</a> <a class="btn secondary" href="/api/motus/sample.csv">Free Sample CSV</a>
          </div>
          <div class="card">
            <span class="pill ok">D&amp;O INSURANCE · BANKING · DEAL FLOW</span>
            <h3 style="margin-top:8px">SEC Form D Daily Private Capital Feed</h3>
            <div class="kpi">$99<span class="muted">/month</span></div>
            <p class="muted">Every new SEC Form D &amp; D/A private offering parsed cleanly from <code>primary_doc.xml</code>: legal entity, state, industry group, total offering USD, amount sold, minimum investment, lead executive officer/GP, and broker-dealer flag.</p>
            <a class="btn" href="#order">Order Daily Feed</a> <a class="btn secondary" href="/api/form-d/sample.csv">Free Sample CSV</a>
          </div>
          <div class="card">
            <span class="pill warn">ONE-TIME FIXED DELIVERABLE</span>
            <h3 style="margin-top:8px">Custom Filtered Extract / Backfill</h3>
            <div class="kpi">$49<span class="muted"> one-time</span></div>
            <p class="muted">Custom state, fleet-size, industry, or minimum-raise CSV + JSON extract delivered within 1 business day with SHA-256 source provenance receipts. Ideal for single campaigns or territory testing.</p>
            <a class="btn" href="#order">Request Custom Extract</a>
          </div>
        </div>

        <h2>Live Preview: Recent FMCSA 30-Day Insurance Suspension Notices (<a href="/motus">View All &rarr;</a>)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Served</th><th>USDOT / MC</th><th>Carrier &amp; State</th><th>Fleet</th><th>Incumbent Insurer</th><th>30-Day Cutoff</th></tr></thead>
          <tbody>${(topMotus.results || []).map((r) => `<tr>
            <td>${escHtml(r.event_date)}</td>
            <td><a href="/dot/${escHtml(r.usdot_number)}"><strong>${escHtml(r.usdot_number)}</strong></a> <span class="muted">${escHtml(r.docket_number || "")}</span></td>
            <td><strong>${escHtml(r.legal_name || "Pending Census")}</strong> <span class="muted">${escHtml([r.phy_city, r.phy_state].filter(Boolean).join(", "))}</span></td>
            <td>${r.power_units !== null ? `${escHtml(r.power_units)} trucks` : "—"}</td>
            <td>${escHtml(r.incumbent_insurer || "—")}</td>
            <td><span class="pill danger">${escHtml(r.effective_date || "—")}</span></td>
          </tr>`).join("")}</tbody>
        </table></div>

        <h2>Live Preview: Recent SEC Form D Private Capital Offerings (<a href="/form-d">View All &rarr;</a>)</h2>
        <div class="scroll"><table>
          <thead><tr><th>Filed</th><th>Issuer</th><th>State</th><th>Industry</th><th>Offering Size</th><th>Lead Officer / GP</th></tr></thead>
          <tbody>${(topFormD.results || []).map((r) => `<tr>
            <td>${escHtml(r.file_date)}</td>
            <td><strong>${escHtml(r.entity_name)}</strong></td>
            <td>${escHtml(r.state || "—")}</td>
            <td>${escHtml(r.industry_group || "—")}</td>
            <td><strong>${escHtml(fmtUsd(r.total_offering_usd))}</strong></td>
            <td>${escHtml(r.lead_related_person || "—")}</td>
          </tr>`).join("")}</tbody>
        </table></div>

        <h2 id="order">Order a Feed or Custom Extract</h2>
        <div class="card">
          <form method="POST" action="/api/order">
            <div class="form-grid">
              <div>
                <label class="muted">Deliverable</label><br />
                <select name="product_sku" required style="width:100%;margin-top:4px">
                  <option value="motus-daily-feed-79mo">FMCSA MOTUS Daily Event Feed ($79/mo)</option>
                  <option value="formd-daily-feed-99mo">SEC Form D Daily Private Capital Feed ($99/mo)</option>
                  <option value="custom-backfill-extract-49">Custom Filtered Backfill Extract ($49 one-time)</option>
                  <option value="institutional-archive-license">Institutional Longitudinal Archive License (Quoted)</option>
                </select>
              </div>
              <div>
                <label class="muted">Work Email (for delivery &amp; Stripe invoice)</label><br />
                <input type="email" name="buyer_email" required placeholder="buyer@agency.com" style="width:100%;margin-top:4px" />
              </div>
              <div>
                <label class="muted">Company / Agency</label><br />
                <input name="company" placeholder="Acme Commercial Insurance" style="width:100%;margin-top:4px" />
              </div>
              <div>
                <label class="muted">Filters (required for custom backfill: feed, dates, and selection)</label><br />
                <input name="filter_spec" placeholder="e.g. SEC Form D, 2026-12-01 to 2026-12-15, technology" style="width:100%;margin-top:4px" />
              </div>
            </div>
            <div style="margin-top:12px">
              <button class="btn" type="submit">Submit Order Request</button>
              <span class="muted" style="margin-left:10px">No upfront charge until sample scope is confirmed via Stripe invoice.</span>
            </div>
          </form>
        </div>`;

      return htmlResp(
        layout("DWS Public Signals — FMCSA MOTUS Insurance Lapse & SEC Form D Daily Feeds", "Longitudinal public-record commercial intelligence feeds for trucking insurance/factoring (post-L&I FMCSA MOTUS) and private capital (SEC EDGAR Form D).", body, "home")
      );
    }

    return new Response("Not found", { status: 404 });
  },
};
