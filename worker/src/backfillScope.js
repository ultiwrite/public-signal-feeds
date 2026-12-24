// Strict scoped fulfillment for custom_backfill_extract_49 ($49) in DWS Public Signals.
// Enforces:
//   1. Explicit purchased scope parsing & validation from realized_payments.custom_input
//   2. Stream binding (motus | bmc35 | formd | awards) — refuses ambiguous/blank/unknown scope
//   3. Real calendar date bounds (from_date <= to_date) verified against actual D1 archive coverage
//   4. Rejection of unauthorized query-string scope expansion (HTTP 403, never marks fulfilled_at)
//   5. Completeness guard (refuses silent truncation above MAX_BACKFILL_ROWS without marking fulfilled_at)
//   6. Idempotent fulfillment timestamping (marks fulfilled_at ONLY after scoped export succeeds)
//   7. Formula-injection-safe CSV escaping and private no-store response headers

export const CUSTOM_BACKFILL_SKU = "custom_backfill_extract_49";
export const MAX_BACKFILL_ROWS = 5000;

const US_STATES = new Set([
  "AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD",
  "MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC",
  "SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC","PR","VI","GU","AS","MP",
]);

const STREAM_SPECS = {
  motus: {
    id: "motus",
    label: "FMCSA MOTUS Carrier Events",
    table: "motus_events",
    dateCol: "event_date",
    stateCol: "phy_state",
    orderBy: "event_date DESC, COALESCE(power_units,0) DESC",
  },
  bmc35: {
    id: "bmc35",
    label: "FMCSA BMC-35 Pending Cancellations",
    table: "motus_pending_cancellations",
    dateCol: "cancl_effective_date",
    stateCol: "phy_state",
    orderBy: "cancl_effective_date ASC, COALESCE(power_units,0) DESC",
  },
  formd: {
    id: "formd",
    label: "SEC EDGAR Form D / D-A Filings",
    table: "form_d_filings",
    dateCol: "file_date",
    stateCol: "state",
    orderBy: "file_date DESC, COALESCE(total_offering_usd,0) DESC",
  },
  awards: {
    id: "awards",
    label: "USAspending Commercial Prime Awards",
    table: "federal_awards",
    dateCol: "start_date",
    stateCol: "state_code",
    orderBy: "start_date DESC, COALESCE(award_amount_usd,0) DESC",
  },
};

const EXPANSION_QUERY_PARAMS = [
  "state",
  "from",
  "from_date",
  "start",
  "to",
  "to_date",
  "end",
  "usdot",
  "cik",
  "naics",
  "agency",
  "industry",
  "insurer",
  "event_type",
  "type",
  "min_usd",
  "all",
  "limit",
  "offset",
  "scope",
  "custom_input",
];

function isValidIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function escapeLike(raw) {
  return String(raw).replace(/[\\%_]/g, "\\$&");
}

function csvSafeCell(v) {
  const raw = String(v ?? "").replace(/\r?\n/g, " ");
  const safe = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  return /[",]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}

function normalizeStreamToken(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  if (s === "motus" || s === "fmcsa_motus" || s === "fmcsa-motus" || s === "motus_events") return "motus";
  if (s === "bmc35" || s === "bmc-35" || s === "bmc_35" || s === "fmcsa_bmc35_pending" || s === "cancellations") return "bmc35";
  if (s === "formd" || s === "form-d" || s === "form_d" || s === "sec_form_d" || s === "sec-form-d") return "formd";
  if (s === "awards" || s === "usaspending" || s === "usaspending_awards" || s === "federal_awards") return "awards";
  return null;
}

function detectStreamsInText(text) {
  const found = new Set();
  const low = text.toLowerCase();
  if (/\b(?:fmcsa[_-]?)?motus(?:[_-]?events)?\b/.test(low)) found.add("motus");
  if (/\b(?:fmcsa[_-]?)?bmc[_-]?35\b|\bpending[_ -]?cancellations?\b/.test(low)) found.add("bmc35");
  if (/\b(?:sec[_ -]?)?form[_ -]?d(?:\/a)?\b|\bformd\b/.test(low)) found.add("formd");
  if (/\b(?:federal[_ -]?)?awards\b|\busaspending\b/.test(low)) found.add("awards");
  return [...found];
}

/**
 * Parses and strictly validates the buyer-purchased scope persisted on realized_payments.custom_input.
 * Accepts Stripe checkout custom_fields formatted as `key=value; key2=value2` or structured free text
 * inside a field value (e.g. `scope=motus state=TX 2026-12-01..2026-12-20`).
 */
export function parseCustomBackfillScope(rawCustomInput) {
  const raw = String(rawCustomInput ?? "").trim();
  const errors = [];
  if (!raw || raw.length > 500) {
    return {
      ok: false,
      errors: ["Purchased order is missing a valid custom_input scope specification (requires dataset stream and date range or explicit filter)."],
      scope: null,
    };
  }

  // Split Stripe custom_fields (`key=val; key2=val2`), also unwrapping wrapper keys like `backfill_scope=...` or `scope=...`
  const kv = new Map();
  const freeSegments = [];
  const parts = raw.split(/[;\n|]+/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0) {
      const key = part.slice(0, eqIdx).trim().toLowerCase();
      const val = part.slice(eqIdx + 1).trim();
      if (["scope", "backfill_scope", "custom_scope", "request_scope", "filter", "filters", "dataset_scope", "notes"].includes(key)) {
        if (val) freeSegments.push(val);
      } else if (val) {
        kv.set(key, val);
      }
    } else {
      freeSegments.push(part);
    }
  }

  // Also parse inline `key=value` or `key:value` tokens inside freeSegments
  const leftoverFree = [];
  for (const seg of freeSegments) {
    const tokens = seg.split(/[\s,]+/).filter(Boolean);
    for (const tok of tokens) {
      const m = /^([a-z_]+)[=:](.+)$/i.exec(tok);
      if (m) {
        const k = m[1].toLowerCase();
        const v = m[2].trim();
        if (["stream", "dataset", "feed", "from", "from_date", "start", "since", "to", "to_date", "end", "until", "state", "usdot", "dot", "cik", "naics", "agency", "industry", "insurer", "event_type", "type", "min_usd"].includes(k)) {
          if (!kv.has(k)) kv.set(k, v);
          continue;
        }
      }
      leftoverFree.push(tok);
    }
  }

  const freeText = leftoverFree.join(" ");

  // 1. Stream resolution (must resolve unambiguously to exactly one supported stream)
  let stream = null;
  const explicitStreamRaw = kv.get("stream") || kv.get("dataset") || kv.get("feed") || null;
  if (explicitStreamRaw) {
    stream = normalizeStreamToken(explicitStreamRaw);
    if (!stream) {
      errors.push(`Unsupported dataset stream "${explicitStreamRaw}". Supported streams: motus, bmc35, formd, awards.`);
    }
  } else {
    const detected = detectStreamsInText(freeText);
    if (detected.length === 0) {
      errors.push("Missing dataset stream. Specify one of: motus, bmc35, formd, or awards.");
    } else if (detected.length > 1) {
      errors.push(`Ambiguous multi-stream scope (${detected.join(", ")}). Each custom backfill order must specify exactly one dataset stream.`);
    } else {
      stream = detected[0];
    }
  }

  // 2. Date bounds resolution
  let fromDate = kv.get("from_date") || kv.get("from") || kv.get("start") || kv.get("since") || null;
  let toDate = kv.get("to_date") || kv.get("to") || kv.get("end") || kv.get("until") || null;

  // Check explicit YYYY-MM-DD..YYYY-MM-DD or `YYYY-MM-DD to YYYY-MM-DD` in freeText
  const rangeMatch = /(\d{4}-\d{2}-\d{2})\s*(?:\.\.|to|through|thru)\s*(\d{4}-\d{2}-\d{2})/i.exec(freeText);
  if (rangeMatch) {
    if (!fromDate) fromDate = rangeMatch[1];
    if (!toDate) toDate = rangeMatch[2];
  } else {
    const singleDates = [...freeText.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)].map((m) => m[1]);
    if (singleDates.length === 1 && !fromDate && !toDate) {
      fromDate = singleDates[0];
      toDate = singleDates[0];
    } else if (singleDates.length === 2 && !fromDate && !toDate) {
      fromDate = singleDates[0];
      toDate = singleDates[1];
    } else if (singleDates.length > 2) {
      errors.push("Ambiguous date specification: more than two dates found in custom_input.");
    }
  }

  if (fromDate && !isValidIsoDate(fromDate)) {
    errors.push(`Invalid from_date "${fromDate}". Must be a real calendar date in YYYY-MM-DD format.`);
    fromDate = null;
  }
  if (toDate && !isValidIsoDate(toDate)) {
    errors.push(`Invalid to_date "${toDate}". Must be a real calendar date in YYYY-MM-DD format.`);
    toDate = null;
  }
  if (fromDate && toDate && fromDate > toDate) {
    errors.push(`Invalid date range: from_date (${fromDate}) is after to_date (${toDate}).`);
  }

  // 3. Optional entity / attribute filters
  let state = kv.get("state") ? kv.get("state").trim().toUpperCase() : null;
  if (state && !US_STATES.has(state)) {
    // Form D sometimes stores full state names; allow letters/spaces for formd only if explicit key
    if (!(stream === "formd" && /^[A-Z][A-Z\s]{2,30}$/.test(state))) {
      errors.push(`Invalid state filter "${state}". Use a 2-letter US state code (e.g. TX, CA).`);
      state = null;
    }
  }

  let usdot = null;
  const rawUsdot = kv.get("usdot") || kv.get("dot") || null;
  if (rawUsdot) {
    const cleaned = rawUsdot.replace(/^(?:USDOT|DOT)[\s:#-]*/i, "").replace(/^0+/, "");
    if (!/^\d{1,10}$/.test(cleaned)) errors.push(`Invalid usdot "${rawUsdot}".`);
    else if (stream && stream !== "motus" && stream !== "bmc35") errors.push(`usdot filter is only valid for motus or bmc35, not ${stream}.`);
    else usdot = cleaned;
  }

  let cik = null;
  const rawCik = kv.get("cik") || null;
  if (rawCik) {
    const cleaned = rawCik.replace(/^CIK[\s:#-]*/i, "").replace(/^0+/, "");
    if (!/^\d{1,10}$/.test(cleaned)) errors.push(`Invalid cik "${rawCik}".`);
    else if (stream && stream !== "formd") errors.push(`cik filter is only valid for formd, not ${stream}.`);
    else cik = cleaned;
  }

  let naics = null;
  const rawNaics = kv.get("naics") || null;
  if (rawNaics) {
    if (!/^\d{2,6}$/.test(rawNaics)) errors.push(`Invalid naics "${rawNaics}".`);
    else if (stream && stream !== "awards") errors.push(`naics filter is only valid for awards, not ${stream}.`);
    else naics = rawNaics;
  }

  let eventType = null;
  const rawEventType = kv.get("event_type") || kv.get("type") || null;
  if (rawEventType) {
    const norm = rawEventType.trim().toLowerCase();
    if (norm !== "suspension_notice" && norm !== "new_authority") {
      errors.push(`Invalid event_type "${rawEventType}". Use suspension_notice or new_authority.`);
    } else if (stream && stream !== "motus") {
      errors.push(`event_type filter is only valid for motus, not ${stream}.`);
    } else {
      eventType = norm;
    }
  }

  const industry = kv.get("industry")?.trim() || null;
  if (industry && stream && stream !== "formd") {
    errors.push(`industry filter is only valid for formd, not ${stream}.`);
  }
  const agency = kv.get("agency")?.trim() || null;
  if (agency && stream && stream !== "awards") {
    errors.push(`agency filter is only valid for awards, not ${stream}.`);
  }
  const insurer = kv.get("insurer")?.trim() || null;
  if (insurer && stream && stream !== "bmc35") {
    errors.push(`insurer filter is only valid for bmc35, not ${stream}.`);
  }

  let minUsd = null;
  const rawMinUsd = kv.get("min_usd") || null;
  if (rawMinUsd) {
    const n = Number(rawMinUsd);
    if (!Number.isFinite(n) || n < 0) errors.push(`Invalid min_usd "${rawMinUsd}".`);
    else if (stream && stream !== "formd" && stream !== "awards") errors.push(`min_usd filter is only valid for formd or awards, not ${stream}.`);
    else minUsd = n;
  }

  // Require at least a date bound OR an explicit narrowing filter so blank/stream-only inputs fail closed
  const hasNarrowingConstraint = Boolean(
    fromDate || toDate || state || usdot || cik || naics || eventType || industry || agency || insurer || minUsd !== null
  );
  if (stream && !hasNarrowingConstraint) {
    errors.push("Custom backfill scope must include a date range (YYYY-MM-DD..YYYY-MM-DD) or an explicit filter (state, usdot, cik, naics, agency, industry, insurer, or event_type).");
  }

  if (errors.length > 0 || !stream) {
    return { ok: false, errors, scope: null };
  }

  return {
    ok: true,
    errors: [],
    scope: {
      stream,
      fromDate,
      toDate,
      state,
      usdot,
      cik,
      naics,
      eventType,
      industry,
      agency,
      insurer,
      minUsd,
    },
  };
}

export function formatScopeSummary(scope) {
  if (!scope) return "Unscoped / review required";
  const parts = [`stream=${scope.stream}`];
  if (scope.fromDate || scope.toDate) parts.push(`dates=${scope.fromDate || "*"}..${scope.toDate || "*"}`);
  if (scope.state) parts.push(`state=${scope.state}`);
  if (scope.usdot) parts.push(`usdot=${scope.usdot}`);
  if (scope.cik) parts.push(`cik=${scope.cik}`);
  if (scope.naics) parts.push(`naics=${scope.naics}`);
  if (scope.eventType) parts.push(`event_type=${scope.eventType}`);
  if (scope.industry) parts.push(`industry=${scope.industry}`);
  if (scope.agency) parts.push(`agency=${scope.agency}`);
  if (scope.insurer) parts.push(`insurer=${scope.insurer}`);
  if (scope.minUsd !== null) parts.push(`min_usd=${scope.minUsd}`);
  return parts.join("; ");
}

function buildScopedWhere(scope) {
  const spec = STREAM_SPECS[scope.stream];
  const where = [];
  const binds = [];

  if (scope.fromDate) {
    where.push(`${spec.dateCol} >= ?`);
    binds.push(scope.fromDate);
  }
  if (scope.toDate) {
    where.push(`${spec.dateCol} <= ?`);
    binds.push(scope.toDate);
  }
  if (scope.state) {
    if (scope.stream === "formd") {
      where.push(`UPPER(COALESCE(${spec.stateCol},'')) LIKE UPPER(?) ESCAPE '\\'`);
      binds.push(`%${escapeLike(scope.state)}%`);
    } else {
      where.push(`UPPER(COALESCE(${spec.stateCol},'')) = ?`);
      binds.push(scope.state);
    }
  }
  if (scope.usdot) {
    where.push("CAST(usdot_number AS INTEGER) = ?");
    binds.push(Number(scope.usdot));
  }
  if (scope.cik) {
    where.push("CAST(cik AS INTEGER) = ?");
    binds.push(Number(scope.cik));
  }
  if (scope.naics) {
    where.push("COALESCE(naics_code,'') LIKE ? ESCAPE '\\'");
    binds.push(`${escapeLike(scope.naics)}%`);
  }
  if (scope.eventType) {
    where.push("event_type = ?");
    binds.push(scope.eventType);
  }
  if (scope.industry) {
    where.push("UPPER(COALESCE(industry_group,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(scope.industry)}%`);
  }
  if (scope.agency) {
    where.push("UPPER(COALESCE(awarding_agency,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(scope.agency)}%`);
  }
  if (scope.insurer) {
    where.push("UPPER(COALESCE(insurance_company_name,'')) LIKE UPPER(?) ESCAPE '\\'");
    binds.push(`%${escapeLike(scope.insurer)}%`);
  }
  if (scope.minUsd !== null) {
    const col = scope.stream === "formd" ? "total_offering_usd" : "award_amount_usd";
    where.push(`COALESCE(${col}, 0) >= ?`);
    binds.push(scope.minUsd);
  }

  return {
    spec,
    whereSql: where.length ? "WHERE " + where.join(" AND ") : "",
    binds,
  };
}

function privateJson(body, status) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Validates and fulfills a paid `custom_backfill_extract_49` order strictly within its purchased scope.
 * Never marks `fulfilled_at` when scope is missing, invalid, out of archive bounds, empty, truncated,
 * or challenged by an unauthorized scope-expansion query parameter.
 */
export async function fulfillCustomBackfillResponse(env, rec, reqUrl, format = "csv") {
  if (!rec || rec.product_sku !== CUSTOM_BACKFILL_SKU || rec.payment_status !== "paid" || Number(rec.refunded_cents || 0) > 0) {
    return privateJson({ ok: false, error: "invalid_or_unpaid_order" }, 403);
  }

  const parsed = parseCustomBackfillScope(rec.custom_input);
  if (!parsed.ok || !parsed.scope) {
    return privateJson(
      {
        ok: false,
        error: "scope_pending_or_invalid",
        message: "This custom backfill order does not carry a valid, unambiguous scope specification. No file was issued and the order has not been marked fulfilled. Contact support with your session ID for scoped fulfillment or a full refund.",
        checkout_session_id: rec.checkout_session_id || null,
        purchased_custom_input: rec.custom_input || null,
        validation_errors: parsed.errors,
        fulfilled: false,
      },
      422
    );
  }

  const scope = parsed.scope;

  // Reject any attempt to expand or alter the purchased scope via URL query parameters
  const sp = reqUrl?.searchParams;
  if (sp) {
    const requestedStreamRaw = sp.get("stream");
    if (requestedStreamRaw !== null && requestedStreamRaw.trim() !== "") {
      const requestedStream = normalizeStreamToken(requestedStreamRaw);
      if (requestedStream !== scope.stream) {
        return privateJson(
          {
            ok: false,
            error: "unauthorized_scope_expansion",
            message: `This paid order is bound exclusively to dataset stream "${scope.stream}" and cannot export "${requestedStreamRaw}".`,
            enforced_scope: scope,
            fulfilled: false,
          },
          403
        );
      }
    }
    const forbiddenOverrides = EXPANSION_QUERY_PARAMS.filter((param) => sp.has(param));
    if (forbiddenOverrides.length > 0) {
      return privateJson(
        {
          ok: false,
          error: "unauthorized_scope_expansion",
          message: `Query parameters (${forbiddenOverrides.join(", ")}) cannot modify or expand the purchased backfill scope.`,
          enforced_scope: scope,
          fulfilled: false,
        },
        403
      );
    }
  }

  const { spec, whereSql, binds } = buildScopedWhere(scope);

  // Check actual archive bounds and exact match count BEFORE delivering or stamping fulfilled_at
  const boundsRow = await env.DB.prepare(
    `SELECT count(*) AS total_archive, min(${spec.dateCol}) AS earliest_date, max(${spec.dateCol}) AS latest_date FROM ${spec.table}`
  ).first();

  const earliestDate = boundsRow?.earliest_date ? String(boundsRow.earliest_date).slice(0, 10) : null;
  const latestDate = boundsRow?.latest_date ? String(boundsRow.latest_date).slice(0, 10) : null;

  if (!earliestDate || !latestDate || Number(boundsRow?.total_archive || 0) === 0) {
    return privateJson(
      {
        ok: false,
        error: "archive_coverage_unavailable",
        message: `Archived dataset "${spec.id}" currently has no indexed records to fulfill this backfill. Contact support for manual fulfillment or a refund.`,
        enforced_scope: scope,
        archive_bounds: { earliest_date: earliestDate, latest_date: latestDate, total_archive: Number(boundsRow?.total_archive || 0) },
        fulfilled: false,
      },
      422
    );
  }

  if (scope.fromDate && isValidIsoDate(earliestDate) && scope.fromDate < earliestDate) {
    return privateJson(
      {
        ok: false,
        error: "requested_scope_exceeds_archive_coverage",
        message: `Requested start date (${scope.fromDate}) precedes archived coverage for ${spec.id} (earliest archived date: ${earliestDate}). Partial history is never silently substituted as a complete backfill. Contact support for manual backfill or a refund.`,
        enforced_scope: scope,
        archive_bounds: { earliest_date: earliestDate, latest_date: latestDate, total_archive: Number(boundsRow.total_archive) },
        fulfilled: false,
      },
      422
    );
  }

  if (scope.toDate && isValidIsoDate(earliestDate) && scope.toDate < earliestDate) {
    return privateJson(
      {
        ok: false,
        error: "requested_scope_exceeds_archive_coverage",
        message: `Requested end date (${scope.toDate}) precedes archived coverage for ${spec.id} (earliest archived date: ${earliestDate}). Contact support for manual backfill or a refund.`,
        enforced_scope: scope,
        archive_bounds: { earliest_date: earliestDate, latest_date: latestDate, total_archive: Number(boundsRow.total_archive) },
        fulfilled: false,
      },
      422
    );
  }

  const countRow = await env.DB.prepare(`SELECT count(*) AS c FROM ${spec.table} ${whereSql}`).bind(...binds).first();
  const totalMatched = Number(countRow?.c || 0);

  if (totalMatched === 0) {
    return privateJson(
      {
        ok: false,
        error: "no_matching_archived_records",
        message: "No archived records matched the purchased backfill scope. The order has not been marked fulfilled; contact support for manual review or a refund.",
        enforced_scope: scope,
        archive_bounds: { earliest_date: earliestDate, latest_date: latestDate, total_archive: Number(boundsRow.total_archive) },
        total_matched: 0,
        fulfilled: false,
      },
      422
    );
  }

  if (totalMatched > MAX_BACKFILL_ROWS) {
    return privateJson(
      {
        ok: false,
        error: "scope_exceeds_single_export_cap",
        message: `Purchased scope matched ${totalMatched} rows, exceeding the single-file export completeness limit (${MAX_BACKFILL_ROWS}). Truncated output is refused; contact support for split archive delivery.`,
        enforced_scope: scope,
        total_matched: totalMatched,
        max_single_export_rows: MAX_BACKFILL_ROWS,
        fulfilled: false,
      },
      422
    );
  }

  const rowsRes = await env.DB.prepare(
    `SELECT * FROM ${spec.table} ${whereSql} ORDER BY ${spec.orderBy} LIMIT ?`
  )
    .bind(...binds, MAX_BACKFILL_ROWS)
    .all();
  const rows = rowsRes?.results || [];

  // Completeness sanity check: delivered row count must match exact scoped count
  if (rows.length !== totalMatched) {
    return privateJson(
      {
        ok: false,
        error: "incomplete_scoped_read",
        message: "Archive read returned fewer rows than counted for the purchased scope. Retry shortly or contact support.",
        enforced_scope: scope,
        expected_rows: totalMatched,
        returned_rows: rows.length,
        fulfilled: false,
      },
      503
    );
  }

  // Mark fulfilled idempotently ONLY after scoped validation & complete read succeed
  await env.DB.prepare(
    "UPDATE realized_payments SET fulfilled_at = COALESCE(fulfilled_at, ?) WHERE fulfillment_token = ?"
  )
    .bind(new Date().toISOString(), rec.fulfillment_token)
    .run();

  const scopeSummary = formatScopeSummary(scope);

  if (format === "json") {
    return privateJson(
      {
        ok: true,
        order_sku: rec.product_sku,
        checkout_session_id: rec.checkout_session_id || null,
        stream: spec.id,
        dataset_label: spec.label,
        purchased_custom_input: rec.custom_input,
        enforced_scope: scope,
        scope_summary: scopeSummary,
        archive_bounds: { earliest_date: earliestDate, latest_date: latestDate, total_archive: Number(boundsRow.total_archive) },
        complete_for_scope: true,
        total_matched: totalMatched,
        count: rows.length,
        rows,
      },
      200
    );
  }

  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const body = [cols.join(","), ...rows.map((r) => cols.map((k) => csvSafeCell(r[k])).join(","))].join("\r\n");
  const dateStamp = new Date().toISOString().slice(0, 10);

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="dws-backfill-${spec.id}-${dateStamp}.csv"`,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-dws-enforced-scope": scopeSummary,
      "x-dws-total-matched": String(totalMatched),
    },
  });
}
