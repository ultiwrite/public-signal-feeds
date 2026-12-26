import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUltiwriteEscalationHint,
  buildUsdotCommercialOptions,
  classifySignalsTrafficWithTool,
  isDirectoryProbeTool,
  summarizeTelemetryRows,
} from "../src/telemetryConversion.js";

test("isDirectoryProbeTool detects automated MCP directory probes and excludes them from organic traffic", () => {
  assert.equal(isDirectoryProbeTool("__mcp_index_nonexistent__"), true);
  assert.equal(isDirectoryProbeTool("__mcpcheckup_probe_nonexistent_tool__"), true);
  assert.equal(isDirectoryProbeTool("nagent_readiness_probe_no_such_tool"), true);
  assert.equal(isDirectoryProbeTool("lookup_usdot_motus"), false);
  assert.equal(isDirectoryProbeTool("query_federal_awards"), false);

  const req = new Request("https://signals.estcheck.com/mcp", {
    headers: { "user-agent": "Mozilla/5.0" },
  });
  assert.equal(classifySignalsTrafficWithTool(req, "__mcp_index_nonexistent__"), "directory_probe");
  assert.equal(classifySignalsTrafficWithTool(req, "lookup_usdot_motus"), "organic_external");
});

test("summarizeTelemetryRows separates substantive queries from initialize handshakes and legacy directory probes", () => {
  const summary = summarizeTelemetryRows({
    trafficRows: [
      { traffic_class: "organic_external", c: 2050 },
      { traffic_class: "internal_probe", c: 178 },
      { traffic_class: "synthetic", c: 1 },
    ],
    eventTypeRows: [
      { event_type: "initialize", c: 1878 },
      { event_type: "tools_call", c: 112 },
      { event_type: "discovery_server_card", c: 36 },
      { event_type: "discovery_ai_catalog", c: 17 },
      { event_type: "resources_read", c: 8 },
      { event_type: "prompts_get", c: 3 },
    ],
    toolRows: [
      { tool_name: "get_archive_status", c: 24 },
      { tool_name: "lookup_usdot_motus", c: 20 },
      { tool_name: "query_federal_awards", c: 18 },
      { tool_name: "query_motus_events", c: 17 },
      { tool_name: "query_form_d_filings", c: 16 },
      { tool_name: "check_dossier_coverage", c: 6 },
      { tool_name: "query_pending_cancellations", c: 5 },
      { tool_name: "__mcp_index_nonexistent__", c: 4 },
      { tool_name: "__mcpcheckup_probe_nonexistent_tool__", c: 1 },
      { tool_name: "nagent_readiness_probe_no_such_tool", c: 1 },
    ],
  });

  assert.equal(summary.organic_external, 2044);
  assert.equal(summary.excluded, 185);
  assert.equal(summary.directory_probe_calls, 6);
  assert.equal(summary.substantive_tool_calls_organic, 82);
  assert.equal(summary.by_event_type_organic.tools_call, 106);
  assert.equal(summary.by_tool_organic.__mcp_index_nonexistent__, undefined);
  assert.equal(summary.by_tool_organic.lookup_usdot_motus, 20);
});

test("buildUsdotCommercialOptions and Ultiwrite escalation preserve authorized one-time pricing with zero subscriptions", () => {
  const opts = buildUsdotCommercialOptions({
    usdot: "1234567",
    pay: {
      dossier_15: "https://buy.stripe.com/dossier",
      backfill_49: "https://buy.stripe.com/backfill",
    },
    ymdStart: "2026-12-12",
    ymdEnd: "2026-12-26",
    scopeSyntax: "stream=<motus|bmc35|formd|awards> YYYY-MM-DD..YYYY-MM-DD",
    customBackfillSku: "custom_backfill_extract_49",
  });

  assert.equal(opts.single_entity_dossier_15.reference, "USDOT 1234567");
  assert.equal(opts.custom_backfill_extract_49.scope_example, "stream=motus usdot=1234567 2026-12-12..2026-12-26");
  assert.equal(opts.counterparty_investigation_escalation.pricing_model, "one_time_per_investigation_no_subscription");
  assert.deepEqual(opts.counterparty_investigation_escalation.tiers_usd, {
    P1: 199,
    P2: 399,
    P3: 699,
    document_forensics_addon: 149,
  });

  const esc = buildUltiwriteEscalationHint("Form D issuer due diligence");
  assert.equal(esc.mcp_endpoint, "https://mcp.dwsoffshorepartners.com/mcp");
});
