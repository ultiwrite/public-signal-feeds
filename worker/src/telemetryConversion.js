// Privacy-preserving MCP telemetry classification, machine-consumable commercial continuation,
// and 8-stage funnel attribution for DWS Public Signals (EstCheck).
//
// Funnel stages (strictly privacy-preserving, zero PII in continuation IDs):
//   SUBSTANTIVE_TOOL_USE -> QUALIFIED_ESCALATION -> OFFER_PRESENTED -> OFFER_FOLLOWED
//   -> CHECKOUT_STARTED -> PAYMENT_CONFIRMED -> REPORT_DELIVERED -> RETURNING_PURCHASE

export const SUBSTANTIVE_SIGNAL_TOOLS = new Set([
  "lookup_usdot_motus",
  "query_motus_events",
  "query_pending_cancellations",
  "query_form_d_filings",
  "query_form_d_index",
  "query_federal_awards",
  "check_dossier_coverage",
]);

export const FUNNEL_STAGES = [
  "SUBSTANTIVE_TOOL_USE",
  "QUALIFIED_ESCALATION",
  "OFFER_PRESENTED",
  "OFFER_FOLLOWED",
  "CHECKOUT_REDIRECTED",
  "CHECKOUT_STARTED",
  "CHECKOUT_EXPIRED",
  "PAYMENT_CONFIRMED",
  "REPORT_DELIVERED",
  "RETURNING_PURCHASE",
];

const FUNNEL_STAGE_SET = new Set(FUNNEL_STAGES);

const DIRECTORY_PROBE_TOOL_RE = /^(?:__mcp|__verifymcp|nagent_readiness_probe|mcp_probe_|health_probe_)/i;
const SAFE_CID_RE = /^[A-Za-z0-9_-]{6,96}$/;

export function isDirectoryProbeTool(toolName) {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  return DIRECTORY_PROBE_TOOL_RE.test(trimmed);
}

export function isValidFunnelStage(stage) {
  return typeof stage === "string" && FUNNEL_STAGE_SET.has(stage);
}

export function classifySignalsTrafficWithTool(req, toolName = null) {
  if (isDirectoryProbeTool(toolName)) return "directory_probe";
  if (!req || !req.headers) return "organic_external";
  const h = k => (req.headers.get(k) || "").trim().toLowerCase();
  if (h("x-dws-probe") || h("x-dws-health-probe")) return "internal_probe";
  if (h("x-synthetic-check") || h("x-dws-synthetic")) return "synthetic";
  const ua = h("user-agent");
  if (/\b(playwright|puppeteer|headlesschrome|selenium|synthetic|benchmark)\b/i.test(ua)) return "synthetic";
  if (/\b(curl|wget|python-requests|go-http-client|undici|node\/2|uptime|pingdom|healthcheck|dws-probe)\b/i.test(ua)) return "internal_probe";
  return "organic_external";
}

export function generateContinuationId(toolName, sku) {
  const toolSlug = String(toolName || "mcp").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 12) || "mcp";
  const skuSlug = String(sku || "offer").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 14) || "offer";
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14).padEnd(12, "0");
  return `cid_${toolSlug}_${skuSlug}_${rand}`;
}

export function sanitizeContinuationId(raw) {
  const val = String(raw || "").trim();
  return SAFE_CID_RE.test(val) ? val : null;
}

export function classifyToolCallSessions(callRows = [], { windowSec = 15, sweepMinDistinctTools = 4 } = {}) {
  const sorted = [...callRows]
    .filter(r => r && r.observed_utc && r.tool_name)
    .map(r => ({
      tsMs: Date.parse(r.observed_utc),
      tool_name: String(r.tool_name).trim(),
    }))
    .filter(r => Number.isFinite(r.tsMs))
    .sort((a, b) => a.tsMs - b.tsMs);

  const clusters = [];
  const windowMs = Math.max(1, Number(windowSec) || 15) * 1000;
  for (const item of sorted) {
    const prev = clusters[clusters.length - 1];
    if (!prev || item.tsMs - prev.endMs > windowMs) {
      clusters.push({ startMs: item.tsMs, endMs: item.tsMs, calls: [item] });
    } else {
      prev.endMs = item.tsMs;
      prev.calls.push(item);
    }
  }

  let interactive_sessions = 0;
  let interactive_substantive_calls = 0;
  let automated_sweep_sessions = 0;
  let automated_sweep_calls = 0;
  let standalone_status_pings = 0;
  let directory_probe_tool_calls = 0;

  for (const cl of clusters) {
    const distinctTools = new Set(cl.calls.map(c => c.tool_name));
    const hasProbeTool = cl.calls.some(c => isDirectoryProbeTool(c.tool_name));
    if (distinctTools.size >= sweepMinDistinctTools) {
      automated_sweep_sessions += 1;
      automated_sweep_calls += cl.calls.length;
      continue;
    }
    if (hasProbeTool && cl.calls.every(c => isDirectoryProbeTool(c.tool_name) || c.tool_name === "get_archive_status")) {
      directory_probe_tool_calls += cl.calls.length;
      continue;
    }
    if (cl.calls.every(c => c.tool_name === "get_archive_status")) {
      standalone_status_pings += cl.calls.length;
      continue;
    }
    const substantiveInCluster = cl.calls.filter(c => SUBSTANTIVE_SIGNAL_TOOLS.has(c.tool_name)).length;
    if (substantiveInCluster > 0) {
      interactive_sessions += 1;
      interactive_substantive_calls += substantiveInCluster;
    } else {
      directory_probe_tool_calls += cl.calls.filter(c => isDirectoryProbeTool(c.tool_name)).length;
    }
  }

  return {
    total_tool_call_rows_audited: sorted.length,
    total_clusters: clusters.length,
    cluster_window_sec: windowSec,
    sweep_min_distinct_tools: sweepMinDistinctTools,
    interactive_sessions,
    interactive_substantive_calls,
    automated_sweep_sessions,
    automated_sweep_calls,
    standalone_status_pings,
    directory_probe_tool_calls,
  };
}

export function summarizeTelemetryRows({ trafficRows = [], eventTypeRows = [], toolRows = [], callRows = null }) {
  let organic_external = 0;
  let excluded = 0;
  let directory_probe_calls = 0;

  for (const r of trafficRows) {
    const count = Number(r.c || 0);
    if (r.traffic_class === "organic_external") organic_external += count;
    else {
      excluded += count;
      if (r.traffic_class === "directory_probe") directory_probe_calls += count;
    }
  }

  const by_event_type_organic = {};
  for (const r of eventTypeRows) {
    if (r.event_type) by_event_type_organic[r.event_type] = Number(r.c || 0);
  }

  const by_tool_organic = {};
  let substantive_tool_calls_organic = 0;
  let legacy_probe_tools_reclassified = 0;

  for (const r of toolRows) {
    const name = r.tool_name;
    const count = Number(r.c || 0);
    if (!name) continue;
    if (isDirectoryProbeTool(name)) {
      legacy_probe_tools_reclassified += count;
      continue;
    }
    by_tool_organic[name] = count;
    if (SUBSTANTIVE_SIGNAL_TOOLS.has(name)) {
      substantive_tool_calls_organic += count;
    }
  }

  const adjustedOrganic = Math.max(0, organic_external - legacy_probe_tools_reclassified);
  const adjustedExcluded = excluded + legacy_probe_tools_reclassified;
  const adjustedDirectoryProbes = directory_probe_calls + legacy_probe_tools_reclassified;
  if (legacy_probe_tools_reclassified > 0 && typeof by_event_type_organic.tools_call === "number") {
    by_event_type_organic.tools_call = Math.max(0, by_event_type_organic.tools_call - legacy_probe_tools_reclassified);
  }

  const result = {
    organic_external: adjustedOrganic,
    excluded: adjustedExcluded,
    directory_probe_calls: adjustedDirectoryProbes,
    substantive_tool_calls_organic,
    by_event_type_organic,
    by_tool_organic,
  };
  if (Array.isArray(callRows)) {
    result.session_audit = classifyToolCallSessions(callRows);
  }
  return result;
}

export function buildUltiwriteEscalationHint(contextLabel) {
  return {
    product: "Ultiwrite Investigative Intelligence (DWS Engine)",
    scope: contextLabel,
    pricing_model: "one_time_per_investigation_no_subscription",
    tiers_usd: { P1: 199, P2: 399, P3: 699, document_forensics_addon: 149 },
    new_account_complimentary_investigations: 0,
    mcp_endpoint: "https://mcp.dwsoffshorepartners.com/mcp",
    discovery_url: "https://dwsoffshorepartners.com/llms.txt",
    web_console: "https://dwsoffshorepartners.com/",
  };
}

export function buildTrackedContinueUrl({ origin = "https://signals.estcheck.com", sku, toolName, continuationId }) {
  const base = String(origin || "https://signals.estcheck.com").replace(/\/+$/, "");
  const params = new URLSearchParams();
  params.set("sku", String(sku || ""));
  if (toolName) params.set("tool", String(toolName));
  if (continuationId) params.set("cid", String(continuationId));
  return `${base}/go/continue?${params.toString()}`;
}

/**
 * Strictly allowlisted continuation redirect resolver — NEVER allows arbitrary redirect destinations.
 * Appends Stripe's native `client_reference_id` on Stripe Payment Links for privacy-preserving attribution.
 */
export function resolveTrackedContinueRedirect({ sku, continuationId, pay }) {
  const cleanSku = String(sku || "").trim();
  const safeCid = sanitizeContinuationId(continuationId);
  const allowlist = {
    single_entity_dossier_15: { baseUrl: pay.dossier_15, isStripeCheckout: true },
    custom_backfill_extract_49: { baseUrl: pay.backfill_49, isStripeCheckout: true },
    motus_daily_feed_79mo: { baseUrl: pay.motus_79mo, isStripeCheckout: true },
    formd_daily_feed_99mo: { baseUrl: pay.formd_99mo, isStripeCheckout: true },
    ultiwrite_investigation: { baseUrl: "https://dwsoffshorepartners.com/pricing", isStripeCheckout: false },
    ultiwrite_forensics_29: { baseUrl: "https://ultiwrite.tech/pricing", isStripeCheckout: false },
  };
  const entry = allowlist[cleanSku];
  if (!entry || !entry.baseUrl) {
    return { ok: false, error: "unsupported_sku" };
  }
  const url = new URL(entry.baseUrl);
  if (entry.isStripeCheckout && safeCid) {
    url.searchParams.set("client_reference_id", safeCid);
  } else if (!entry.isStripeCheckout && safeCid) {
    url.searchParams.set("utm_source", "estcheck_mcp");
    url.searchParams.set("cid", safeCid);
  }
  return {
    ok: true,
    sku: cleanSku,
    continuationId: safeCid,
    isStripeCheckout: entry.isStripeCheckout,
    redirectUrl: url.toString(),
  };
}

/**
 * Machine-consumable commercial continuation contract (dws-commercial-continuation@1.0).
 * Only emitted on genuinely qualified results so free tools stay high-signal and never spam.
 */
export function buildCommercialContinuation({
  origin = "https://signals.estcheck.com",
  toolName,
  establishedForFree,
  unresolvedGap,
  whyPaidAddsValue,
  primaryOffer,
  alternativeOffers = [],
  continuationId,
}) {
  const cid = sanitizeContinuationId(continuationId) || generateContinuationId(toolName, primaryOffer.sku);
  const trackedContinueUrl = buildTrackedContinueUrl({
    origin,
    sku: primaryOffer.sku,
    toolName,
    continuationId: cid,
  });
  return {
    schema: "dws-commercial-continuation@1.0",
    continuation_id: cid,
    source_tool: toolName,
    established_for_free: establishedForFree,
    unresolved_gap: unresolvedGap,
    why_paid_adds_value: whyPaidAddsValue,
    recommended_offer: {
      sku: primaryOffer.sku,
      price_usd: primaryOffer.price_usd,
      currency: "USD",
      pricing_model: primaryOffer.pricing_model || "one_time",
      deliverable: primaryOffer.deliverable,
      required_input: primaryOffer.required_input,
      tracked_continue_url: trackedContinueUrl,
      direct_checkout_url: primaryOffer.checkout_url,
      retrieval_mechanism: primaryOffer.retrieval_mechanism,
    },
    alternative_offers: alternativeOffers.map(alt => ({
      ...alt,
      tracked_continue_url: alt.sku
        ? buildTrackedContinueUrl({ origin, sku: alt.sku, toolName, continuationId: cid })
        : undefined,
    })),
  };
}

export function buildUsdotCommercialOptions({
  usdot,
  pay,
  ymdStart,
  ymdEnd,
  scopeSyntax,
  customBackfillSku,
  origin = "https://signals.estcheck.com",
  continuationId = null,
}) {
  const cleanDot = String(usdot ?? "").replace(/\D/g, "");
  const cid = sanitizeContinuationId(continuationId) || generateContinuationId("lookup_usdot_motus", "single_entity_dossier_15");
  return {
    single_entity_dossier_15: {
      sku: "single_entity_dossier_15",
      price_usd: 15,
      checkout_url: pay.dossier_15,
      tracked_continue_url: buildTrackedContinueUrl({
        origin,
        sku: "single_entity_dossier_15",
        toolName: "lookup_usdot_motus",
        continuationId: cid,
      }),
      reference: cleanDot ? `USDOT ${cleanDot}` : "USDOT <number>",
      instructions: "Enter exact USDOT reference at checkout for SHA-256 archived dossier.",
    },
    custom_backfill_extract_49: {
      sku: customBackfillSku,
      price_usd: 49,
      max_rows: 5000,
      checkout_url: pay.backfill_49,
      tracked_continue_url: buildTrackedContinueUrl({
        origin,
        sku: customBackfillSku,
        toolName: "lookup_usdot_motus",
        continuationId: cid,
      }),
      scope_example: cleanDot ? `stream=motus usdot=${cleanDot} ${ymdStart}..${ymdEnd}` : `stream=motus ${ymdStart}..${ymdEnd}`,
      scope_syntax: scopeSyntax,
    },
    counterparty_investigation_escalation: buildUltiwriteEscalationHint(
      cleanDot ? `Full multi-document underwriting & fraud investigation for USDOT ${cleanDot}` : "Full multi-document motor-carrier underwriting investigation",
    ),
  };
}

export function summarizeCommercialFunnel({
  attribution = null,
  funnelRows = [],
  bySkuRows = [],
  byToolRows = [],
  telemetrySummary = null,
  paymentSummary = null,
}) {
  const stages = Object.fromEntries(FUNNEL_STAGES.map(s => [s, 0]));
  for (const r of funnelRows) {
    if (isValidFunnelStage(r.stage)) {
      stages[r.stage] = Number(r.c || 0);
    }
  }
  const historicalSubstantiveCalls = Number(telemetrySummary?.substantive_tool_calls_organic || 0);
  const verifiedPaidOrders = Number(paymentSummary?.paid_orders || 0);
  const realizedCashUsd = Number(paymentSummary?.realized_cash_usd || 0);

  const effectiveSubstantive = Math.max(stages.SUBSTANTIVE_TOOL_USE, historicalSubstantiveCalls);
  const tracked = {
    redirects: Number(attribution?.redirects || 0),
    starts: Number(attribution?.starts || 0),
    expired: Number(attribution?.expired || 0),
    converted: Number(attribution?.converted || 0),
    from_offer: Number(attribution?.from_offer || 0),
  };

  const safeRate = (num, den) => (den > 0 ? Number((num / den).toFixed(4)) : 0);

  const by_sku = {};
  for (const r of bySkuRows) {
    if (!r.sku || !isValidFunnelStage(r.stage)) continue;
    if (!by_sku[r.sku]) by_sku[r.sku] = {};
    by_sku[r.sku][r.stage] = Number(r.c || 0);
  }

  const by_tool = {};
  for (const r of byToolRows) {
    if (!r.source_tool || !isValidFunnelStage(r.stage)) continue;
    if (!by_tool[r.source_tool]) by_tool[r.source_tool] = {};
    by_tool[r.source_tool][r.stage] = Number(r.c || 0);
  }

  return {
    schema: "dws-commercial-funnel@1.1",
    organic_only: true,
    stage_semantics: {
      offer_followed: "GET /go/continue redirect request for an allowlisted offer SKU",
      checkout_redirected: "302 redirect issued to Stripe Payment Link with client_reference_id; does NOT prove Stripe checkout session initiation",
      checkout_started: "Stripe-verified webhook receipt (checkout.session.completed, checkout.session.async_payment_succeeded, or checkout.session.expired)",
      payment_confirmed_verified_ledger: "Authoritative paid order count from realized_payments ledger (independent of funnel continuation events)",
    },
    stages: {
      ...stages,
      SUBSTANTIVE_TOOL_USE_INSTRUMENTED: stages.SUBSTANTIVE_TOOL_USE,
      SUBSTANTIVE_TOOL_USE_TOTAL_HISTORICAL: effectiveSubstantive,
      PAYMENT_CONFIRMED_VERIFIED_LEDGER: verifiedPaidOrders,
    },
    tracked_checkout_journeys: tracked,
    conversion_rates: {
      substantive_to_qualified_escalation: safeRate(stages.QUALIFIED_ESCALATION, stages.SUBSTANTIVE_TOOL_USE),
      offer_presented_to_followed: safeRate(stages.OFFER_FOLLOWED, stages.OFFER_PRESENTED),
      followed_to_checkout_redirected: safeRate(stages.CHECKOUT_REDIRECTED, stages.OFFER_FOLLOWED),
      checkout_redirected_to_paid: safeRate(tracked.converted, tracked.redirects),
      checkout_started_to_paid: safeRate(tracked.converted, tracked.starts),
      substantive_to_paid_overall: safeRate(tracked.from_offer, stages.SUBSTANTIVE_TOOL_USE),
    },
    strict_cash_basis: {
      verified_paid_orders: verifiedPaidOrders,
      realized_net_cash_usd: realizedCashUsd,
    },
    by_sku,
    by_tool,
  };
}
