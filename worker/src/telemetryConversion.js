// Privacy-preserving MCP telemetry classification & high-intent commercial conversion helpers
// for DWS Public Signals (EstCheck). Separates automated directory/handshake noise from
// genuine substantive data queries and emits query-scoped $15/$49 backfill and canonical
// Ultiwrite ($199/$399/$699 per-investigation) escalation hints without breaking free MCP discovery.

export const SUBSTANTIVE_SIGNAL_TOOLS = new Set([
  "lookup_usdot_motus",
  "query_motus_events",
  "query_pending_cancellations",
  "query_form_d_filings",
  "query_federal_awards",
  "check_dossier_coverage",
]);

const DIRECTORY_PROBE_TOOL_RE = /^(?:__mcp|__verifymcp|nagent_readiness_probe|mcp_probe_|health_probe_)/i;

export function isDirectoryProbeTool(toolName) {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  return DIRECTORY_PROBE_TOOL_RE.test(trimmed);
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

export function summarizeTelemetryRows({ trafficRows = [], eventTypeRows = [], toolRows = [] }) {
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

  // Reclassify legacy probe tool calls stored as organic_external prior to v2.3.3 out of organic totals
  const adjustedOrganic = Math.max(0, organic_external - legacy_probe_tools_reclassified);
  const adjustedExcluded = excluded + legacy_probe_tools_reclassified;
  const adjustedDirectoryProbes = directory_probe_calls + legacy_probe_tools_reclassified;
  if (legacy_probe_tools_reclassified > 0 && typeof by_event_type_organic.tools_call === "number") {
    by_event_type_organic.tools_call = Math.max(0, by_event_type_organic.tools_call - legacy_probe_tools_reclassified);
  }

  return {
    organic_external: adjustedOrganic,
    excluded: adjustedExcluded,
    directory_probe_calls: adjustedDirectoryProbes,
    substantive_tool_calls_organic,
    by_event_type_organic,
    by_tool_organic,
  };
}

export function buildUltiwriteEscalationHint(contextLabel) {
  return {
    product: "Ultiwrite Investigative Intelligence (DWS Engine)",
    scope: contextLabel,
    pricing_model: "one_time_per_investigation_no_subscription",
    tiers_usd: { P1: 199, P2: 399, P3: 699, document_forensics_addon: 149 },
    first_account_investigation_usd: 0,
    mcp_endpoint: "https://mcp.dwsoffshorepartners.com/mcp",
    discovery_url: "https://dwsoffshorepartners.com/llms.txt",
    web_console: "https://dwsoffshorepartners.com/",
  };
}

export function buildUsdotCommercialOptions({ usdot, pay, ymdStart, ymdEnd, scopeSyntax, customBackfillSku }) {
  const cleanDot = String(usdot ?? "").replace(/\D/g, "");
  return {
    single_entity_dossier_15: {
      sku: "single_entity_dossier_15",
      price_usd: 15,
      checkout_url: pay.dossier_15,
      reference: cleanDot ? `USDOT ${cleanDot}` : "USDOT <number>",
      instructions: "Enter exact USDOT reference at checkout for SHA-256 archived dossier.",
    },
    custom_backfill_extract_49: {
      sku: customBackfillSku,
      price_usd: 49,
      max_rows: 5000,
      checkout_url: pay.backfill_49,
      scope_example: cleanDot ? `stream=motus usdot=${cleanDot} ${ymdStart}..${ymdEnd}` : `stream=motus ${ymdStart}..${ymdEnd}`,
      scope_syntax: scopeSyntax,
    },
    counterparty_investigation_escalation: buildUltiwriteEscalationHint(
      cleanDot ? `Full multi-document underwriting & fraud investigation for USDOT ${cleanDot}` : "Full multi-document motor-carrier underwriting investigation",
    ),
  };
}
