import { parseObservedFormDIndexQuery, readObservedFormDIndex } from "./formdObservedIndex.js";
import { readLatestBmcSnapshot, filterLatestBmcRows } from "./bmcCoverage.js";
import { projectFormDCursor } from "./formd.js";
// Indexed historical search endpoints for DWS Public Signals (v2.3.0)
// Replaces sample-only endpoints with full D1-backed, paginated, temporally filterable,
// entity-aware search with explicit coverage metadata and honest unavailable/partial states.

export const SEARCH_SCHEMA_VERSION = "2.3.0";
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 25;
const MAX_OFFSET = 5000;
const MAX_QUERY_LEN = 160;
const RATE_LIMIT_PER_MINUTE = 120;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function jsonSearch(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": status === 200 ? "public, max-age=60" : "no-store",
      "x-content-type-options": "nosniff",
      "x-dws-search-schema": SEARCH_SCHEMA_VERSION,
      ...extraHeaders,
    },
  });
}

function escapeLike(raw) {
  return String(raw).replace(/[\\%_]/g, "\\$&");
}

function parseIntParam(raw, { name, min, max, fallback, errors }) {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (!/^-?\d+$/.test(String(raw).trim())) {
    errors.push(`${name} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  const n = Number(String(raw).trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    errors.push(`${name} must be between ${min} and ${max}`);
    return fallback;
  }
  return n;
}

function parseNonNegNumber(raw, { name, errors }) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) {
    errors.push(`${name} must be a non-negative number`);
    return null;
  }
  return n;
}

function parseIsoDate(raw, { name, errors }) {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim();
  if (!ISO_DATE_RE.test(s) || Number.isNaN(Date.parse(s + "T00:00:00Z"))) {
    errors.push(`${name} must be a valid YYYY-MM-DD date`);
    return null;
  }
  return s;
}

function parseCommonParams(sp) {
  const errors = [];
  const qRaw = sp.get("q");
  const q = qRaw != null ? qRaw.trim() : "";
  if (q.length > MAX_QUERY_LEN) {
    errors.push(`q must be at most ${MAX_QUERY_LEN} characters`);
  }
  const limit = parseIntParam(sp.get("limit"), { name: "limit", min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT, errors });
  const offset = parseIntParam(sp.get("offset"), { name: "offset", min: 0, max: MAX_OFFSET, fallback: 0, errors });
  const fromDate = parseIsoDate(sp.get("from_date"), { name: "from_date", errors });
  const toDate = parseIsoDate(sp.get("to_date"), { name: "to_date", errors });
  if (fromDate && toDate && fromDate > toDate) {
    errors.push("from_date must be less than or equal to to_date");
  }
  return { q, limit, offset, fromDate, toDate, errors };
}

async function hashClientIp(req) {
  const ip =
    req?.headers?.get("cf-connecting-ip") ||
    req?.headers?.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "anonymous";
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dws-search-rl:" + ip));
    return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "fallback";
  }
}

export async function checkSearchRateLimit(req, env, limitPerMinute = RATE_LIMIT_PER_MINUTE) {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowId = Math.floor(nowSec / 60);
  const retryAfterSeconds = Math.max(1, (windowId + 1) * 60 - nowSec);
  const defaultResult = {
    allowed: true,
    limit: limitPerMinute,
    remaining: limitPerMinute - 1,
    retryAfterSeconds,
  };
  if (!env?.DB || typeof env.DB.prepare !== "function") return defaultResult;
  try {
    const clientHash = await hashClientIp(req);
    const key = `search:${clientHash}:${windowId}`;
    const expiresAt = (windowId + 2) * 60;
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS search_rate_limits (bucket_key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)"
    ).run();
    await env.DB.prepare(
      "INSERT INTO search_rate_limits (bucket_key, count, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1"
    )
      .bind(key, expiresAt)
      .run();
    const row = await env.DB.prepare("SELECT count FROM search_rate_limits WHERE bucket_key = ?")
      .bind(key)
      .first();
    const count = Number(row?.count || 1);
    // Opportunistic bounded cleanup of expired windows (~5% of requests)
    if (count === 1 && nowSec % 20 === 0) {
      await env.DB.prepare("DELETE FROM search_rate_limits WHERE expires_at < ?").bind(nowSec).run();
    }
    const remaining = Math.max(0, limitPerMinute - count);
    return {
      allowed: count <= limitPerMinute,
      limit: limitPerMinute,
      remaining,
      retryAfterSeconds,
    };
  } catch {
    // Fail-open on transient storage issue; rate limiting must not break public reads.
    return defaultResult;
  }
}

function buildCoverage({ totalArchiveRecords, earliestDate, latestDate, cursor }) {
  const total = Number(totalArchiveRecords || 0);
  cursor=projectFormDCursor(cursor);
  const cursorStatus = cursor?.status ?? "unknown";
  const cursorCoveragePct =
    cursor?.coverage_pct != null && Number.isFinite(Number(cursor.coverage_pct))
      ? Number(cursor.coverage_pct)
      : null;
  let status = "indexed_historical";
  if (total === 0) {
    status = "empty_archive";
  } else if (
    cursorStatus === "draining" ||
    cursorStatus === "partial" ||
    cursorStatus === "error" ||
    (cursorCoveragePct !== null && cursorCoveragePct < 100)
  ) {
    status = "partial_historical";
  }
  return {
    status,
    isSample: false,
    totalArchiveRecords: total,
    earliestDate: earliestDate ?? null,
    latestDate: latestDate ?? null,
    cursorStatus,
    cursorCoveragePct,
    ...(cursor?.stream==="sec_form_d"?{cursorCoverageBasis:cursor.coverage_basis,cursorCoverageOfDiscoveredOnly:cursor.coverage_of_discovered_only,fullWindowCoverageEstablished:cursor.full_window_coverage_established}:{}),
    cursorLastRunUtc: cursor?.last_run_utc ?? null,
    cursorNotes: cursor?.notes ?? null,
    absentDoesNotEstablishClear: true,
    notice:
      "Indexed historical archive search over DWS D1 storage. Absence from archived records does not establish clean regulatory standing or zero filings outside the archived date window.",
  };
}

function buildPagination({ totalMatched, limit, offset, returned }) {
  const total = Number(totalMatched || 0);
  const hasMore = offset + returned < total && offset + limit <= MAX_OFFSET;
  return {
    totalMatched: total,
    limit,
    offset,
    returned,
    hasMore,
    nextOffset: hasMore ? offset + returned : null,
  };
}

async function safeGetCursor(env, streamName) {
  try {
    return await env.DB.prepare("SELECT * FROM ingestion_cursors WHERE stream = ?")
      .bind(streamName)
      .first();
  } catch {
    return null;
  }
}

function unavailableResponse(stream, sourceTable, err) {
  return jsonSearch(
    {
      ok: false,
      stream,
      schemaVersion: SEARCH_SCHEMA_VERSION,
      status: "unavailable",
      error: "archive_query_unavailable",
      message: "Historical archive database could not satisfy this search request.",
      coverage: {
        status: "unavailable",
        isSample: false,
        totalArchiveRecords: null,
        earliestDate: null,
        latestDate: null,
        absentDoesNotEstablishClear: true,
      },
      provenance: {
        sourceTable,
        queriedUtc: new Date().toISOString(),
        errorClass: err instanceof Error ? err.name : "Error",
      },
      rows: [],
    },
    503
  );
}

function rateLimitHeaders(rl) {
  return {
    "x-ratelimit-limit": String(rl.limit),
    "x-ratelimit-remaining": String(rl.remaining),
  };
}

async function enforceRateLimit(req, env) {
  const rl = await checkSearchRateLimit(req, env);
  if (!rl.allowed) {
    return {
      blocked: jsonSearch(
        {
          ok: false,
          schemaVersion: SEARCH_SCHEMA_VERSION,
          error: "rate_limit_exceeded",
          retryAfterSeconds: rl.retryAfterSeconds,
        },
        429,
        { ...rateLimitHeaders(rl), "retry-after": String(rl.retryAfterSeconds) }
      ),
      rl,
    };
  }
  return { blocked: null, rl };
}

export async function handleObservedFormDIndex(req,env,url) {
  const {blocked,rl}=await enforceRateLimit(req,env);
  if(blocked)return blocked;
  let q;
  try{q=parseObservedFormDIndexQuery(url.searchParams)}catch{
    return jsonSearch({ok:false,error:"invalid_index_query",details:"Use only cik, accession_no, form_type, from_date, to_date, limit and offset; issuer/name/amount filters require XML archive search."},400,rateLimitHeaders(rl));
  }
  const result=await readObservedFormDIndex(env,q);
  return jsonSearch(result,result.ok?200:503,rateLimitHeaders(rl));
}

export async function handleFormDSearch(req, env, url) {
  const { blocked, rl } = await enforceRateLimit(req, env);
  if (blocked) return blocked;

  const sp = url.searchParams;
  const common = parseCommonParams(sp);
  const cikRaw = (sp.get("cik") || "").trim();
  const state = (sp.get("state") || "").trim();
  const industry = (sp.get("industry") || "").trim();
  const formType = (sp.get("form_type") || "").trim().toUpperCase();
  const minOfferingUsd = parseNonNegNumber(sp.get("min_offering_usd"), {
    name: "min_offering_usd",
    errors: common.errors,
  });

  let cik = null;
  if (cikRaw) {
    const cleaned = cikRaw.replace(/^CIK[\s:#-]*/i, "").replace(/^0+/, "");
    if (!/^\d{1,10}$/.test(cleaned)) {
      common.errors.push("cik must be a 1 to 10 digit SEC CIK number");
    } else {
      cik = cleaned;
    }
  }
  if (state.length > 64) common.errors.push("state must be at most 64 characters");
  if (industry.length > 80) common.errors.push("industry must be at most 80 characters");
  if (formType && formType !== "D" && formType !== "D/A") {
    common.errors.push("form_type must be 'D' or 'D/A'");
  }
  if (common.errors.length) {
    return jsonSearch(
      { ok: false, stream: "sec_form_d", schemaVersion: SEARCH_SCHEMA_VERSION, error: "invalid_query_parameter", details: common.errors },
      400,
      rateLimitHeaders(rl)
    );
  }

  const where = [];
  const binds = [];
  if (common.q) {
    const like = `%${escapeLike(common.q)}%`;
    where.push(
      "(entity_name LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(lead_related_person,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(industry_group,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(city,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR cik = ?)"
    );
    binds.push(like, like, like, like, common.q.replace(/^0+/, ""));
  }
  if (cik) {
    where.push("CAST(cik AS INTEGER) = ?");
    binds.push(Number(cik));
  }
  if (state) {
    where.push("UPPER(COALESCE(state,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(state)}%`);
  }
  if (industry) {
    where.push("UPPER(COALESCE(industry_group,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(industry)}%`);
  }
  if (formType) {
    where.push("UPPER(form_type) = ?");
    binds.push(formType);
  }
  if (common.fromDate) {
    where.push("file_date >= ?");
    binds.push(common.fromDate);
  }
  if (common.toDate) {
    where.push("file_date <= ?");
    binds.push(common.toDate);
  }
  if (minOfferingUsd !== null) {
    where.push("COALESCE(total_offering_usd, 0) >= ?");
    binds.push(minOfferingUsd);
  }

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  try {
    const [countRow, rowsRes, statsRow, cursor] = await Promise.all([
      env.DB.prepare(`SELECT count(*) AS c FROM form_d_filings ${whereSql}`).bind(...binds).first(),
      env.DB.prepare(
        `SELECT accession_no,cik,file_date,form_type,entity_name,entity_type,state,city,industry_group,total_offering_usd,total_sold_usd,min_investment_usd,first_sale_date,lead_related_person,has_sales_comp,edgar_url,first_observed_utc,source_sha256,r2_key FROM form_d_filings ${whereSql} ORDER BY file_date DESC, COALESCE(total_offering_usd,0) DESC LIMIT ? OFFSET ?`
      )
        .bind(...binds, common.limit, common.offset)
        .all(),
      env.DB.prepare(
        "SELECT count(*) AS total, min(file_date) AS earliest, max(file_date) AS latest FROM form_d_filings"
      ).first(),
      safeGetCursor(env, "sec_form_d"),
    ]);

    const rows = rowsRes?.results || [];
    return jsonSearch(
      {
        ok: true,
        stream: "sec_form_d",
        schemaVersion: SEARCH_SCHEMA_VERSION,
        count: rows.length,
        query: {
          q: common.q || null,
          cik,
          state: state || null,
          industry: industry || null,
          form_type: formType || null,
          from_date: common.fromDate,
          to_date: common.toDate,
          min_offering_usd: minOfferingUsd,
        },
        coverage: buildCoverage({
          totalArchiveRecords: statsRow?.total,
          earliestDate: statsRow?.earliest,
          latestDate: statsRow?.latest,
          cursor,
        }),
        pagination: buildPagination({
          totalMatched: countRow?.c,
          limit: common.limit,
          offset: common.offset,
          returned: rows.length,
        }),
        provenance: {
          originalPublisher: "U.S. Securities and Exchange Commission (EDGAR)",
          observedIndexEndpoint:"/api/form-d/observed-index",
          digestNotice:"source_sha256 is the recorded source digest; r2_key may address an index receipt rather than the XML body. The index does not prove XML archive completeness.",
          upstreamDataset: "SEC EDGAR Form D / D-A primary_doc.xml",
          sourceTable: "form_d_filings",
          archiveBucket: "dws-public-signals-archive",
          queriedUtc: new Date().toISOString(),
        },
        rows,
      },
      200,
      rateLimitHeaders(rl)
    );
  } catch (err) {
    return unavailableResponse("sec_form_d", "form_d_filings", err);
  }
}

export async function handleMotusSearch(req, env, url) {
  const { blocked, rl } = await enforceRateLimit(req, env);
  if (blocked) return blocked;

  const sp = url.searchParams;
  const common = parseCommonParams(sp);
  const usdotRaw = (sp.get("usdot") || "").trim();
  const docket = (sp.get("docket") || "").trim().toUpperCase();
  const state = (sp.get("state") || "").trim().toUpperCase();
  const eventType = (sp.get("event_type") || sp.get("type") || "").trim();
  const minPowerUnits = parseIntParam(sp.get("min_power_units"), {
    name: "min_power_units",
    min: 0,
    max: 1_000_000,
    fallback: null,
    errors: common.errors,
  });
  const includePending =
    sp.get("include_pending_cancellations") === "1" ||
    sp.get("include_pending_cancellations") === "true";

  let usdot = null;
  if (usdotRaw) {
    const cleaned = usdotRaw.replace(/^(?:USDOT|DOT)[\s:#-]*/i, "").replace(/^0+/, "");
    if (!/^\d{1,10}$/.test(cleaned)) {
      common.errors.push("usdot must be a 1 to 10 digit USDOT number");
    } else {
      usdot = cleaned;
    }
  }
  if (state && !/^[A-Z]{2}$/.test(state)) {
    common.errors.push("state must be a 2-letter US state code");
  }
  if (eventType && eventType !== "suspension_notice" && eventType !== "new_authority") {
    common.errors.push("event_type must be 'suspension_notice' or 'new_authority'");
  }
  if (docket && !/^[A-Z0-9-]{2,20}$/.test(docket)) {
    common.errors.push("docket must be 2 to 20 alphanumeric/hyphen characters");
  }
  if (common.errors.length) {
    return jsonSearch(
      { ok: false, stream: "fmcsa_motus", schemaVersion: SEARCH_SCHEMA_VERSION, error: "invalid_query_parameter", details: common.errors },
      400,
      rateLimitHeaders(rl)
    );
  }

  const where = [];
  const binds = [];
  if (common.q) {
    const like = `%${escapeLike(common.q)}%`;
    where.push(
      "(COALESCE(legal_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR usdot_number = ? OR COALESCE(docket_number,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(incumbent_insurer,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(phy_city,'') LIKE ? ESCAPE '\\' COLLATE NOCASE)"
    );
    binds.push(like, common.q.replace(/[^0-9]/g, "") || common.q, like, like, like);
  }
  if (usdot) {
    where.push("CAST(usdot_number AS INTEGER) = ?");
    binds.push(Number(usdot));
  }
  if (docket) {
    where.push("UPPER(COALESCE(docket_number,'')) LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(docket)}%`);
  }
  if (state) {
    where.push("UPPER(phy_state) = ?");
    binds.push(state);
  }
  if (eventType) {
    where.push("event_type = ?");
    binds.push(eventType);
  }
  if (common.fromDate) {
    where.push("event_date >= ?");
    binds.push(common.fromDate);
  }
  if (common.toDate) {
    where.push("event_date <= ?");
    binds.push(common.toDate);
  }
  if (minPowerUnits !== null) {
    where.push("COALESCE(power_units, 0) >= ?");
    binds.push(minPowerUnits);
  }

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  try {
    const queries = [
      env.DB.prepare(`SELECT count(*) AS c FROM motus_events ${whereSql}`).bind(...binds).first(),
      env.DB.prepare(
        `SELECT event_key,event_type,usdot_number,docket_number,legal_name,op_auth_type,event_date,effective_date,event_desc,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind,min_cov_amount,bipd_file,incumbent_insurer,cancl_effective_date,undeliverable_mail,first_observed_utc,last_seen_utc,source_sha256,r2_key FROM motus_events ${whereSql} ORDER BY event_date DESC, COALESCE(power_units,0) DESC LIMIT ? OFFSET ?`
      )
        .bind(...binds, common.limit, common.offset)
        .all(),
      env.DB.prepare(
        "SELECT count(*) AS total, min(event_date) AS earliest, max(event_date) AS latest FROM motus_events"
      ).first(),
      safeGetCursor(env, "fmcsa_motus_events"),
    ];

    if (includePending) {
      const pWhere = [];
      const pBinds = [];
      if (common.q) {
        const like = `%${escapeLike(common.q)}%`;
        pWhere.push(
          "(COALESCE(legal_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR usdot_number = ? OR COALESCE(insurance_company_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE)"
        );
        pBinds.push(like, common.q.replace(/[^0-9]/g, "") || common.q, like);
      }
      if (usdot) {
        pWhere.push("CAST(usdot_number AS INTEGER) = ?");
        pBinds.push(Number(usdot));
      }
      if (state) {
        pWhere.push("UPPER(phy_state) = ?");
        pBinds.push(state);
      }
      if (minPowerUnits !== null) {
        pWhere.push("COALESCE(power_units, 0) >= ?");
        pBinds.push(minPowerUnits);
      }
      const pWhereSql = pWhere.length ? "WHERE " + pWhere.join(" AND ") : "";
      queries.push(
        env.DB.prepare(
          `SELECT cancel_key,usdot_number,docket_number,legal_name,phy_city,phy_state,phy_zip,power_units,ins_form_code,ins_type_desc,insurance_company_name,max_cov_amount,effective_date,cancl_effective_date,first_observed_utc,source_sha256 FROM motus_pending_cancellations ${pWhereSql} ORDER BY cancl_effective_date ASC, COALESCE(power_units,0) DESC LIMIT ?`
        )
          .bind(...pBinds, common.limit)
          .all()
      );
    }

    const [countRow, rowsRes, statsRow, cursor, pendingRes] = await Promise.all(queries);
    const rows = rowsRes?.results || [];
    const payload = {
      ok: true,
      stream: "fmcsa_motus",
      schemaVersion: SEARCH_SCHEMA_VERSION,
      count: rows.length,
      query: {
        q: common.q || null,
        usdot,
        docket: docket || null,
        state: state || null,
        event_type: eventType || null,
        from_date: common.fromDate,
        to_date: common.toDate,
        min_power_units: minPowerUnits,
        include_pending_cancellations: includePending,
      },
      coverage: buildCoverage({
        totalArchiveRecords: statsRow?.total,
        earliestDate: statsRow?.earliest,
        latestDate: statsRow?.latest,
        cursor,
      }),
      pagination: buildPagination({
        totalMatched: countRow?.c,
        limit: common.limit,
        offset: common.offset,
        returned: rows.length,
      }),
      provenance: {
        originalPublisher: "U.S. Department of Transportation — FMCSA MOTUS",
        upstreamDataset: "data.transportation.gov Socrata (e67p-xyd5, dm5j-zc6c, az4n-8mr2, inys-ebih, 3uet-3z4i)",
        sourceTable: "motus_events",
        archiveBucket: "dws-public-signals-archive",
        queriedUtc: new Date().toISOString(),
      },
      rows,
    };
    if (includePending) {
      payload.pendingCancellations = pendingRes?.results || [];
      payload.pendingCancellationsScope = "indexed_historical_archive_not_current_membership";
      payload.latestObservedCancellationsEndpoint = "/api/bmc35/search?view=latest_snapshot";
    }
    return jsonSearch(payload, 200, rateLimitHeaders(rl));
  } catch (err) {
    return unavailableResponse("fmcsa_motus", "motus_events", err);
  }
}

export async function handleBmc35Search(req, env, url) {
  const { blocked, rl } = await enforceRateLimit(req, env);
  if (blocked) return blocked;

  const sp = url.searchParams;
  const common = parseCommonParams(sp);
  const view=sp.get("view")||"archive";
  if(!["archive","latest_snapshot"].includes(view)||sp.getAll("view").length>1)common.errors.push("view must be archive or latest_snapshot");
  const usdotRaw = (sp.get("usdot") || "").trim();
  const state = (sp.get("state") || "").trim().toUpperCase();
  const insurer = (sp.get("insurer") || "").trim();
  const minPowerUnits = parseIntParam(sp.get("min_power_units"), {
    name: "min_power_units",
    min: 0,
    max: 1_000_000,
    fallback: null,
    errors: common.errors,
  });

  let usdot = null;
  if (usdotRaw) {
    const cleaned = usdotRaw.replace(/^(?:USDOT|DOT)[\s:#-]*/i, "").replace(/^0+/, "");
    if (!/^\d{1,10}$/.test(cleaned)) {
      common.errors.push("usdot must be a 1 to 10 digit USDOT number");
    } else {
      usdot = cleaned;
    }
  }
  if (state && !/^[A-Z]{2}$/.test(state)) {
    common.errors.push("state must be a 2-letter US state code");
  }
  if (insurer.length > 100) common.errors.push("insurer must be at most 100 characters");
  if (common.errors.length) {
    return jsonSearch(
      { ok: false, stream: "fmcsa_bmc35_pending", schemaVersion: SEARCH_SCHEMA_VERSION, error: "invalid_query_parameter", details: common.errors },
      400,
      rateLimitHeaders(rl)
    );
  }

  if(view==="latest_snapshot"){
    const snapshot=await readLatestBmcSnapshot(env);
    if(!snapshot.ok)return jsonSearch({ok:false,stream:"fmcsa_bmc35_pending",schemaVersion:SEARCH_SCHEMA_VERSION,
      view,coverage:{status:"unavailable",reason:snapshot.reason,absentDoesNotEstablishClear:true},error:"current_snapshot_unavailable"},503,rateLimitHeaders(rl));
    const matches=filterLatestBmcRows(snapshot.rows,{q:common.q,usdot,state,insurer,fromDate:common.fromDate,toDate:common.toDate,minPowerUnits});
    const rows=matches.slice(common.offset,common.offset+common.limit);
    return jsonSearch({ok:true,stream:"fmcsa_bmc35_pending",schemaVersion:SEARCH_SCHEMA_VERSION,view,count:rows.length,
      coverage:snapshot.coverage,pagination:buildPagination({totalMatched:matches.length,limit:common.limit,offset:common.offset,returned:rows.length}),rows},
      200,{...rateLimitHeaders(rl),"cache-control":"no-store"});
  }

  const where = [];
  const binds = [];
  if (common.q) {
    const like = `%${escapeLike(common.q)}%`;
    where.push(
      "(COALESCE(legal_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR usdot_number = ? OR COALESCE(docket_number,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(insurance_company_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(phy_city,'') LIKE ? ESCAPE '\\' COLLATE NOCASE)"
    );
    binds.push(like, common.q.replace(/[^0-9]/g, "") || common.q, like, like, like);
  }
  if (usdot) {
    where.push("CAST(usdot_number AS INTEGER) = ?");
    binds.push(Number(usdot));
  }
  if (state) {
    where.push("UPPER(phy_state) = ?");
    binds.push(state);
  }
  if (insurer) {
    where.push("UPPER(COALESCE(insurance_company_name,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(insurer)}%`);
  }
  if (common.fromDate) {
    where.push("cancl_effective_date >= ?");
    binds.push(common.fromDate);
  }
  if (common.toDate) {
    where.push("cancl_effective_date <= ?");
    binds.push(common.toDate);
  }
  if (minPowerUnits !== null) {
    where.push("COALESCE(power_units, 0) >= ?");
    binds.push(minPowerUnits);
  }

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  try {
    const [countRow, rowsRes, statsRow, cursor] = await Promise.all([
      env.DB.prepare(`SELECT count(*) AS c FROM motus_pending_cancellations ${whereSql}`).bind(...binds).first(),
      env.DB.prepare(
        `SELECT cancel_key,usdot_number,docket_number,legal_name,phy_city,phy_state,phy_zip,power_units,add_date,hm_ind,ins_form_code,ins_type_desc,policy_no,insurance_company_name,max_cov_amount,effective_date,cancl_effective_date,first_observed_utc,last_seen_utc,source_sha256,r2_key FROM motus_pending_cancellations ${whereSql} ORDER BY cancl_effective_date ASC, COALESCE(power_units,0) DESC LIMIT ? OFFSET ?`
      )
        .bind(...binds, common.limit, common.offset)
        .all(),
      env.DB.prepare(
        "SELECT count(*) AS total, min(cancl_effective_date) AS earliest, max(cancl_effective_date) AS latest FROM motus_pending_cancellations"
      ).first(),
      safeGetCursor(env, "fmcsa_bmc35_pending"),
    ]);

    const rows = rowsRes?.results || [];
    return jsonSearch(
      {
        ok: true,
        stream: "fmcsa_bmc35_pending",
        schemaVersion: SEARCH_SCHEMA_VERSION,
        count: rows.length,
        view:"archive",
        current_membership_established:false,
        current_view_endpoint:"/api/bmc35/search?view=latest_snapshot",
        query: {
          q: common.q || null,
          usdot,
          state: state || null,
          insurer: insurer || null,
          from_date: common.fromDate,
          to_date: common.toDate,
          min_power_units: minPowerUnits,
        },
        coverage: buildCoverage({
          totalArchiveRecords: statsRow?.total,
          earliestDate: statsRow?.earliest,
          latestDate: statsRow?.latest,
          cursor,
        }),
        pagination: buildPagination({
          totalMatched: countRow?.c,
          limit: common.limit,
          offset: common.offset,
          returned: rows.length,
        }),
        provenance: {
          originalPublisher: "U.S. Department of Transportation — FMCSA MOTUS",
          upstreamDataset: "data.transportation.gov Socrata 3uet-3z4i (BMC-35 Insurance History / Pending Cancellations)",
          sourceTable: "motus_pending_cancellations",
          archiveBucket: "dws-public-signals-archive",
          queriedUtc: new Date().toISOString(),
        },
        rows,
      },
      200,
      rateLimitHeaders(rl)
    );
  } catch (err) {
    return unavailableResponse("fmcsa_bmc35_pending", "motus_pending_cancellations", err);
  }
}

export async function handleAwardsSearch(req, env, url) {
  const { blocked, rl } = await enforceRateLimit(req, env);
  if (blocked) return blocked;

  const sp = url.searchParams;
  const common = parseCommonParams(sp);
  const awardId = (sp.get("award_id") || "").trim();
  const state = (sp.get("state") || "").trim().toUpperCase();
  const naics = (sp.get("naics") || "").trim();
  const agency = (sp.get("agency") || "").trim();
  const minUsd = parseNonNegNumber(sp.get("min_usd"), { name: "min_usd", errors: common.errors });

  if (state && !/^[A-Z]{2}$/.test(state)) {
    common.errors.push("state must be a 2-letter US state code");
  }
  if (naics && !/^\d{2,6}$/.test(naics)) {
    common.errors.push("naics must be a 2 to 6 digit NAICS code or prefix");
  }
  if (agency.length > 120) common.errors.push("agency must be at most 120 characters");
  if (awardId.length > 64) common.errors.push("award_id must be at most 64 characters");
  if (common.errors.length) {
    return jsonSearch(
      { ok: false, stream: "usaspending_awards", schemaVersion: SEARCH_SCHEMA_VERSION, error: "invalid_query_parameter", details: common.errors },
      400,
      rateLimitHeaders(rl)
    );
  }

  const where = [];
  const binds = [];
  if (common.q) {
    const like = `%${escapeLike(common.q)}%`;
    where.push(
      "(COALESCE(recipient_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(award_id,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(awarding_agency,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR COALESCE(description,'') LIKE ? ESCAPE '\\' COLLATE NOCASE)"
    );
    binds.push(like, like, like, like);
  }
  if (awardId) {
    where.push("UPPER(award_id) = UPPER(?)");
    binds.push(awardId);
  }
  if (state) {
    where.push("UPPER(state_code) = ?");
    binds.push(state);
  }
  if (naics) {
    where.push("COALESCE(naics_code,'') LIKE ? ESCAPE '\\'");
    binds.push(`${escapeLike(naics)}%`);
  }
  if (agency) {
    where.push("UPPER(COALESCE(awarding_agency,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(agency)}%`);
  }
  if (common.fromDate) {
    where.push("start_date >= ?");
    binds.push(common.fromDate);
  }
  if (common.toDate) {
    where.push("start_date <= ?");
    binds.push(common.toDate);
  }
  if (minUsd !== null) {
    where.push("COALESCE(award_amount_usd, 0) >= ?");
    binds.push(minUsd);
  }

  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  try {
    const [countRow, rowsRes, statsRow, cursor] = await Promise.all([
      env.DB.prepare(`SELECT count(*) AS c FROM federal_awards ${whereSql}`).bind(...binds).first(),
      env.DB.prepare(
        `SELECT award_id,recipient_name,start_date,award_amount_usd,awarding_agency,state_code,naics_code,description,first_observed_utc,source_sha256,r2_key FROM federal_awards ${whereSql} ORDER BY start_date DESC, COALESCE(award_amount_usd,0) DESC LIMIT ? OFFSET ?`
      )
        .bind(...binds, common.limit, common.offset)
        .all(),
      env.DB.prepare(
        "SELECT count(*) AS total, min(start_date) AS earliest, max(start_date) AS latest FROM federal_awards"
      ).first(),
      safeGetCursor(env, "usaspending_awards_250k_25m"),
    ]);

    const rows = rowsRes?.results || [];
    return jsonSearch(
      {
        ok: true,
        stream: "usaspending_awards",
        schemaVersion: SEARCH_SCHEMA_VERSION,
        count: rows.length,
        query: {
          q: common.q || null,
          award_id: awardId || null,
          state: state || null,
          naics: naics || null,
          agency: agency || null,
          from_date: common.fromDate,
          to_date: common.toDate,
          min_usd: minUsd,
        },
        coverage: buildCoverage({
          totalArchiveRecords: statsRow?.total,
          earliestDate: statsRow?.earliest,
          latestDate: statsRow?.latest,
          cursor,
        }),
        pagination: buildPagination({
          totalMatched: countRow?.c,
          limit: common.limit,
          offset: common.offset,
          returned: rows.length,
        }),
        provenance: {
          originalPublisher: "U.S. Department of the Treasury — USAspending.gov",
          upstreamDataset: "USAspending.gov Federal Prime Contract Awards ($250k–$25M commercial band)",
          sourceTable: "federal_awards",
          archiveBucket: "dws-public-signals-archive",
          queriedUtc: new Date().toISOString(),
        },
        rows,
      },
      200,
      rateLimitHeaders(rl)
    );
  } catch (err) {
    return unavailableResponse("usaspending_awards", "federal_awards", err);
  }
}
