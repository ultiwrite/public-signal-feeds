import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import {
  FUNNEL_STAGES,
  buildCommercialContinuation,
  buildUltiwriteEscalationHint,
  buildUsdotCommercialOptions,
  classifySignalsTrafficWithTool,
  classifyToolCallSessions,
  isDirectoryProbeTool,
  resolveTrackedContinueRedirect,
  summarizeCommercialFunnel,
  summarizeTelemetryRows,
} from "../src/telemetryConversion.js";

function createFunnelEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE motus_events (event_key TEXT PRIMARY KEY, event_type TEXT, usdot_number TEXT, docket_number TEXT, legal_name TEXT, op_auth_type TEXT, event_date TEXT, effective_date TEXT, event_desc TEXT, phy_city TEXT, phy_state TEXT, phy_zip TEXT, power_units INTEGER, total_drivers INTEGER, add_date TEXT, hm_ind TEXT, min_cov_amount REAL, bipd_file REAL, incumbent_insurer TEXT, cancl_effective_date TEXT, undeliverable_mail TEXT, first_observed_utc TEXT, last_seen_utc TEXT, source_sha256 TEXT, r2_key TEXT);
    CREATE TABLE motus_pending_cancellations (cancel_key TEXT PRIMARY KEY, usdot_number TEXT, docket_number TEXT, legal_name TEXT, phy_city TEXT, phy_state TEXT, phy_zip TEXT, power_units INTEGER, add_date TEXT, hm_ind TEXT, ins_form_code TEXT, ins_type_desc TEXT, policy_no TEXT, insurance_company_name TEXT, max_cov_amount REAL, effective_date TEXT, cancl_effective_date TEXT, first_observed_utc TEXT, last_seen_utc TEXT, source_sha256 TEXT, r2_key TEXT);
    CREATE TABLE form_d_filings (accession_no TEXT PRIMARY KEY, cik TEXT, file_date TEXT, form_type TEXT, entity_name TEXT, entity_type TEXT, state TEXT, city TEXT, industry_group TEXT, total_offering_usd REAL, total_sold_usd REAL, min_investment_usd REAL, first_sale_date TEXT, lead_related_person TEXT, has_sales_comp TEXT, edgar_url TEXT, first_observed_utc TEXT, source_sha256 TEXT, r2_key TEXT);
    CREATE TABLE federal_awards (award_id TEXT PRIMARY KEY, recipient_name TEXT, start_date TEXT, award_amount_usd REAL, awarding_agency TEXT, state_code TEXT, naics_code TEXT, description TEXT, first_observed_utc TEXT, source_sha256 TEXT, r2_key TEXT);
    CREATE TABLE realized_payments (checkout_session_id TEXT PRIMARY KEY, stripe_event_id TEXT, payment_intent_id TEXT, product_sku TEXT, amount_cents INTEGER, currency TEXT, payment_status TEXT, customer_email TEXT, custom_input TEXT, fulfillment_token TEXT, fulfilled_at TEXT, refunded_cents INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE ingestion_cursors (stream TEXT PRIMARY KEY, cursor_date TEXT, cursor_offset INTEGER, upstream_total INTEGER, ingested_total INTEGER, failed_count INTEGER, coverage_pct REAL, last_run_utc TEXT, status TEXT, notes TEXT);
    CREATE TABLE harvest_runs (run_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, source TEXT, records_fetched INTEGER, records_upserted INTEGER, r2_key TEXT, payload_sha256 TEXT, status TEXT, error TEXT);
    INSERT INTO form_d_filings (accession_no, cik, file_date, form_type, entity_name, state, city, industry_group, total_offering_usd, total_sold_usd, lead_related_person, has_sales_comp, edgar_url, first_observed_utc, source_sha256)
      VALUES ('0001234567-26-000001', '1234567', '2026-12-24', 'D', 'Atlas Logistics Fund LP', 'TX', 'Austin', 'Pooled Investment Fund', 5000000, 1200000, 'Jane Doe', 'N', 'https://sec.gov/example', '2026-12-24T00:00:00Z', 'abc123');
    INSERT INTO motus_events (event_key, event_type, usdot_number, docket_number, legal_name, event_date, effective_date, phy_city, phy_state, power_units, first_observed_utc, source_sha256)
      VALUES ('susp:9876543:MC123:2026-12-20', 'suspension_notice', '9876543', 'MC123', 'Summit Freight LLC', '2026-12-20', '2026-12-30', 'Dallas', 'TX', 14, '2026-12-20T00:00:00Z', 'def456');
  `);

  const d1 = {
    prepare(sql) {
      let args = [];
      const stmt = db.prepare(sql);
      return {
        bind(...params) {
          args = params;
          return this;
        },
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
        async first() {
          return stmt.get(...args) || null;
        },
        async all() {
          return { results: stmt.all(...args) };
        },
      };
    },
  };
  return { DB: d1, STRIPE_WEBHOOK_SECRET: "whsec_test_entelechia_ii" };
}

function signStripe(rawBody, secret) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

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
  assert.ok(opts.single_entity_dossier_15.tracked_continue_url.includes("/go/continue?"));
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
  assert.equal(esc.new_account_complimentary_investigations, 0);
  assert.equal("first_account_investigation_usd" in esc, false);
});

test("resolveTrackedContinueRedirect strictly allowlists SKUs, blocks open redirects, and appends client_reference_id", () => {
  const pay = {
    dossier_15: "https://buy.stripe.com/dossier15",
    backfill_49: "https://buy.stripe.com/backfill49",
    motus_79mo: "https://buy.stripe.com/motus79",
    formd_99mo: "https://buy.stripe.com/formd99",
  };
  const ok = resolveTrackedContinueRedirect({
    sku: "single_entity_dossier_15",
    continuationId: "cid_check_dossier_123456",
    pay,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.isStripeCheckout, true);
  assert.equal(ok.redirectUrl, "https://buy.stripe.com/dossier15?client_reference_id=cid_check_dossier_123456");

  const blocked = resolveTrackedContinueRedirect({
    sku: "https://evil.example/phish",
    continuationId: "cid_bad",
    pay,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "unsupported_sku");

  const cont = buildCommercialContinuation({
    toolName: "query_form_d_filings",
    establishedForFree: "Returned 1 filing",
    unresolvedGap: "No lien/bank check",
    whyPaidAddsValue: "Full CSV + JSON backfill",
    primaryOffer: {
      sku: "custom_backfill_extract_49",
      price_usd: 49,
      deliverable: "Up to 5,000 rows",
      required_input: "stream=formd 2026-12-12..2026-12-26",
      checkout_url: pay.backfill_49,
      retrieval_mechanism: "/fulfill?session_id={CHECKOUT_SESSION_ID}",
    },
  });
  assert.equal(cont.schema, "dws-commercial-continuation@1.0");
  assert.equal(cont.recommended_offer.price_usd, 49);
  assert.ok(cont.recommended_offer.tracked_continue_url.includes("cid="));
});

test("end-to-end commercial funnel: redirect honesty, webhook idempotency, repeat purchases, expiration, refund revocation & PR #16 attribution", async () => {
  const env = createFunnelEnv();
  const browserUa = { "user-agent": "Mozilla/5.0 ClaudeDesktop/1.0" };

  // 1. Substantive MCP tool call emits machine-consumable commercial_continuation
  const mcpReq = new Request("https://signals.estcheck.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...browserUa },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_dossier_coverage", arguments: { target: "USDOT 9876543" } },
    }),
  });
  const mcpRes = await worker.fetch(mcpReq, env);
  assert.equal(mcpRes.status, 200);
  const mcpBody = await mcpRes.json();
  const payload = JSON.parse(mcpBody.result.content[0].text);
  assert.equal(payload.reference, "USDOT 9876543");
  assert.equal(payload.commercial_continuation.schema, "dws-commercial-continuation@1.0");
  const cid = payload.continuation_id;
  assert.ok(cid.startsWith("cid_"));

  // 2. Following /go/continue records OFFER_FOLLOWED + CHECKOUT_REDIRECTED, NEVER CHECKOUT_STARTED
  const contRes = await worker.fetch(
    new Request(payload.tracked_continue_url, { method: "GET", headers: browserUa }),
    env,
  );
  assert.equal(contRes.status, 302);
  const loc = contRes.headers.get("location");
  assert.ok(loc.startsWith("https://buy.stripe.com/"));
  assert.ok(loc.includes(`client_reference_id=${cid}`));

  // Repeat click does not inflate unique tracked journeys or fabricate CHECKOUT_STARTED
  await worker.fetch(new Request(payload.tracked_continue_url, { method: "GET", headers: browserUa }), env);
  const preWebhookFunnel = await (await worker.fetch(new Request("https://signals.estcheck.com/api/funnel"), env)).json();
  assert.equal(preWebhookFunnel.commercial_funnel.stages.CHECKOUT_REDIRECTED, 2);
  assert.equal(preWebhookFunnel.commercial_funnel.stages.CHECKOUT_STARTED, 0);
  assert.equal(preWebhookFunnel.commercial_funnel.tracked_checkout_journeys.redirects, 1);
  assert.equal(preWebhookFunnel.commercial_funnel.tracked_checkout_journeys.starts, 0);

  // Open-redirect guard rejects invalid SKU with 400
  const badCont = await worker.fetch(
    new Request("https://signals.estcheck.com/go/continue?sku=https://attacker.test", { method: "GET", headers: browserUa }),
    env,
  );
  assert.equal(badCont.status, 400);

  const postWebhook = async (evObj) => {
    const raw = JSON.stringify(evObj);
    const res = await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signStripe(raw, env.STRIPE_WEBHOOK_SECRET) },
        body: raw,
      }),
      env,
    );
    assert.equal(res.status, 200);
  };

  // 3. Verified Stripe checkout.session.completed webhook + duplicate replay idempotency
  const makePaidEvent = (sessionId, email, refCid) => ({
    id: `evt_${sessionId}`,
    livemode: true,
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        payment_intent: `pi_${sessionId}`,
        payment_status: "paid",
        status: "complete",
        mode: "payment",
        payment_link: "plink_1UnpBaJ19ihkTI27LmQe713O",
        amount_total: 1500,
        currency: "usd",
        client_reference_id: refCid,
        metadata: { offer: "single_entity_dossier_15", product_family: "dws_public_signals" },
        customer_details: { email },
        custom_fields: [{ key: "entity_target", text: { value: "USDOT 9876543" } }],
      },
    },
  });

  await postWebhook(makePaidEvent("cs_live_ent3_001", "buyer@example.com", cid));
  // Duplicate delivery must be completely idempotent (zero double counting)
  await postWebhook(makePaidEvent("cs_live_ent3_001", "buyer@example.com", cid));
  // Returning purchase by same email increments RETURNING_PURCHASE
  await postWebhook(makePaidEvent("cs_live_ent3_002", "buyer@example.com", cid));

  // Separate abandoned session records verified CHECKOUT_STARTED + CHECKOUT_EXPIRED (idempotently)
  const expiredEv = {
    id: "evt_exp_ent3_001",
    livemode: true,
    type: "checkout.session.expired",
    data: {
      object: {
        id: "cs_live_exp_001",
        client_reference_id: "cid_expired_journey_001",
        payment_link: "plink_1UnpCNJ19ihkTI27LtlTZUZS",
        status: "expired", payment_status: "unpaid", mode: "payment", amount_total: 4900, currency: "usd",
        metadata: { offer: "custom_backfill_extract_49", product_family: "dws_public_signals" },
      },
    },
  };
  await postWebhook(expiredEv);
  await postWebhook(expiredEv);

  // 4. Paid fulfillment download records REPORT_DELIVERED
  const rec = await env.DB.prepare("SELECT fulfillment_token FROM realized_payments WHERE checkout_session_id = ?")
    .bind("cs_live_ent3_001")
    .first();
  const dlRes = await worker.fetch(
    new Request(`https://signals.estcheck.com/fulfill/download?token=${encodeURIComponent(rec.fulfillment_token)}&format=json`),
    env,
  );
  assert.equal(dlRes.status, 200);

  // 5. Operational funnel query GET /api/funnel reports every stage accurately
  const funnelRes = await worker.fetch(new Request("https://signals.estcheck.com/api/funnel"), env);
  assert.equal(funnelRes.status, 200);
  const funnelJson = await funnelRes.json();
  const summary = funnelJson.commercial_funnel;
  assert.equal(summary.schema, "dws-commercial-funnel@1.1");
  for (const stage of FUNNEL_STAGES) {
    assert.ok(summary.stages[stage] >= 1, `expected stage ${stage} >= 1`);
  }
  assert.equal(summary.stages.PAYMENT_CONFIRMED, 2);
  assert.equal(summary.stages.CHECKOUT_EXPIRED, 1);
  assert.equal(summary.stages.RETURNING_PURCHASE, 1);
  assert.equal(summary.stages.REPORT_DELIVERED, 1);
  assert.equal(summary.strict_cash_basis.verified_paid_orders, 2);
  assert.equal(summary.strict_cash_basis.realized_net_cash_usd, 30);
  // 2 tracked journeys started (1 paid repeat journey + 1 expired journey) -> 1 converted => 0.5000
  assert.deepEqual(summary.tracked_checkout_journeys, {
    redirects: 1,
    starts: 2,
    expired: 1,
    converted: 1,
    from_offer: 1,
  });
  assert.equal(summary.conversion_rates.checkout_started_to_paid, 0.5);
  assert.equal(summary.conversion_rates.checkout_redirected_to_paid, 1);

  // 6. Refund immediately revokes fulfillment token download (403) and drops net realized cash
  await postWebhook({
    id: "evt_ref_ent3_001",
    livemode: true,
    type: "charge.refunded",
    data: { object: { payment_intent: "pi_cs_live_ent3_001", amount_refunded: 1500 } },
  });
  const revokedDl = await worker.fetch(
    new Request(`https://signals.estcheck.com/fulfill/download?token=${encodeURIComponent(rec.fulfillment_token)}&format=json`),
    env,
  );
  assert.equal(revokedDl.status, 403);
  const postRefundFunnel = await (await worker.fetch(new Request("https://signals.estcheck.com/api/funnel"), env)).json();
  assert.equal(postRefundFunnel.commercial_funnel.strict_cash_basis.realized_net_cash_usd, 15);

  // Pure unit check on summarizeCommercialFunnel zero-division safety
  const emptySummary = summarizeCommercialFunnel({});
  assert.equal(emptySummary.conversion_rates.substantive_to_paid_overall, 0);
});

test("unlinked orders and raw payment events cannot inflate tracked conversion or ledger counts", () => {
  for (const [events, orders] of [[1, 0], [0, 3]]) {
    const summary = summarizeCommercialFunnel({
      funnelRows: [{ stage: "CHECKOUT_STARTED", c: 1 }, { stage: "PAYMENT_CONFIRMED", c: events }],
      paymentSummary: { paid_orders: orders },
    });
    assert.equal(summary.stages.PAYMENT_CONFIRMED_VERIFIED_LEDGER, orders);
    assert.equal(summary.conversion_rates.checkout_started_to_paid, 0);
  }
});

test("classifyToolCallSessions separates 4+ tool automated directory sweeps and status pings from interactive sessions", () => {
  const audit = classifyToolCallSessions([
    // Automated 5-tool directory sweep within 3 seconds
    { observed_utc: "2026-12-22T05:07:32Z", tool_name: "get_archive_status" },
    { observed_utc: "2026-12-22T05:07:33Z", tool_name: "lookup_usdot_motus" },
    { observed_utc: "2026-12-22T05:07:33Z", tool_name: "query_motus_events" },
    { observed_utc: "2026-12-22T05:07:34Z", tool_name: "query_form_d_filings" },
    { observed_utc: "2026-12-22T05:07:35Z", tool_name: "query_federal_awards" },
    // Standalone status health ping
    { observed_utc: "2026-12-22T06:00:00Z", tool_name: "get_archive_status" },
    // Genuine interactive 2-call session
    { observed_utc: "2026-12-22T08:10:00Z", tool_name: "lookup_usdot_motus" },
    { observed_utc: "2026-12-22T08:10:04Z", tool_name: "check_dossier_coverage" },
  ]);
  assert.equal(audit.automated_sweep_sessions, 1);
  assert.equal(audit.automated_sweep_calls, 5);
  assert.equal(audit.standalone_status_pings, 1);
  assert.equal(audit.interactive_sessions, 1);
  assert.equal(audit.interactive_substantive_calls, 2);
});

test("signed checkout events cannot confer public entitlements through a copied SKU or wrong price", async () => {
  const env = createFunnelEnv();
  const offers = [
    ["single_entity_dossier_15", "plink_1UnpBaJ19ihkTI27LmQe713O", "payment", 1500],
    ["custom_backfill_extract_49", "plink_1UnpCNJ19ihkTI27LtlTZUZS", "payment", 4900],
    ["motus_daily_feed_79mo", "plink_1UnpCNJ19ihkTI27eh118hjt", "subscription", 7900],
    ["formd_daily_feed_99mo", "plink_1UnpCNJ19ihkTI27maNqLaby", "subscription", 9900],
  ];
  let seq = 0;
  async function send(offer, overrides = {}, type = "checkout.session.completed") {
    const [sku, link, mode, amount] = offer;
    const id = "cs_fixture_" + (++seq);
    const raw = JSON.stringify({ id: "evt_" + id, livemode: true, type, data: { object: {
      id, status: "complete", payment_status: "paid", payment_link: link, mode,
      amount_total: amount, currency: "usd",
      metadata: { offer: sku, product_family: "dws_public_signals" },
      ...overrides,
    } } });
    const res = await worker.fetch(new Request("https://signals.estcheck.com/api/stripe-webhook", {
      method: "POST", headers: { "stripe-signature": signStripe(raw, env.STRIPE_WEBHOOK_SECRET) }, body: raw
    }), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    const row = await env.DB.prepare("SELECT * FROM realized_payments WHERE checkout_session_id = ?").bind(id).first();
    return { body, row };
  }
  for (const offer of offers) {
    for (const bad of [
      { payment_link: "plink_unrelated" }, { payment_link: null },
      { amount_total: offer[3] - 1 }, { amount_total: String(offer[3]) },
      { currency: "eur" }, { mode: offer[2] === "payment" ? "subscription" : "payment" },
      { metadata: { offer: offer[0], product_family: "unrelated" } },
      { status: "open" },
    ]) {
      const result = await send(offer, bad);
      assert.equal(result.row, null, offer[0] + JSON.stringify(bad));
      assert.equal(result.body.ignored, "checkout_contract_mismatch");
    }
    const valid = await send(offer);
    assert.equal(valid.row.product_sku, offer[0]);
    assert.equal(valid.row.amount_cents, offer[3]);
  }
  const wrongExpired = await send(offers[0], { status: "expired", payment_status: "unpaid", payment_link: "plink_unrelated" }, "checkout.session.expired");
  assert.equal(wrongExpired.body.ignored, "checkout_contract_mismatch");
  assert.equal(wrongExpired.row, null);
  const validAsync = await send(offers[1], {}, "checkout.session.async_payment_succeeded");
  assert.equal(validAsync.row.product_sku, offers[1][0]);
});
