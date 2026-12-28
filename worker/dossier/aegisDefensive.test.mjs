import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.js";
import { resolveTrackedContinueRedirect, sanitizeContinuationId } from "../src/telemetryConversion.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SYNTH_EMAIL_A = "buyer-a@example.test";
const SYNTH_EMAIL_B = "buyer-b@example.test";
const SYNTH_SECRET = "whsec_aegis_synthetic_secret";
const HARVEST_FIXTURE = "harvest_aegis_fixture_secret";

function createDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE motus_events (
      event_key TEXT PRIMARY KEY, event_type TEXT, usdot_number TEXT, docket_number TEXT,
      legal_name TEXT, op_auth_type TEXT, event_date TEXT, effective_date TEXT, event_desc TEXT,
      phy_city TEXT, phy_state TEXT, phy_zip TEXT, power_units INTEGER, total_drivers INTEGER,
      add_date TEXT, hm_ind TEXT, min_cov_amount REAL, bipd_file REAL, incumbent_insurer TEXT,
      cancl_effective_date TEXT, undeliverable_mail TEXT, first_observed_utc TEXT, last_seen_utc TEXT,
      source_sha256 TEXT, r2_key TEXT
    );
    CREATE TABLE motus_pending_cancellations (
      cancel_key TEXT PRIMARY KEY, usdot_number TEXT, docket_number TEXT, legal_name TEXT,
      phy_city TEXT, phy_state TEXT, phy_zip TEXT, power_units INTEGER, add_date TEXT, hm_ind TEXT,
      ins_form_code TEXT, ins_type_desc TEXT, policy_no TEXT, insurance_company_name TEXT,
      max_cov_amount REAL, effective_date TEXT, cancl_effective_date TEXT, first_observed_utc TEXT,
      last_seen_utc TEXT, source_sha256 TEXT, r2_key TEXT
    );
    CREATE TABLE form_d_filings (
      accession_no TEXT PRIMARY KEY, cik TEXT, file_date TEXT, form_type TEXT, entity_name TEXT,
      entity_type TEXT, state TEXT, city TEXT, industry_group TEXT, total_offering_usd REAL,
      total_sold_usd REAL, min_investment_usd REAL, first_sale_date TEXT, lead_related_person TEXT,
      has_sales_comp TEXT, edgar_url TEXT, first_observed_utc TEXT, source_sha256 TEXT, r2_key TEXT
    );
    CREATE TABLE federal_awards (
      award_id TEXT PRIMARY KEY, recipient_name TEXT, start_date TEXT, award_amount_usd REAL,
      awarding_agency TEXT, state_code TEXT, naics_code TEXT, description TEXT,
      first_observed_utc TEXT, source_sha256 TEXT, r2_key TEXT
    );
    CREATE TABLE realized_payments (
      checkout_session_id TEXT PRIMARY KEY, stripe_event_id TEXT, payment_intent_id TEXT,
      product_sku TEXT, amount_cents INTEGER, currency TEXT, payment_status TEXT,
      customer_email TEXT, custom_input TEXT, fulfillment_token TEXT, fulfilled_at TEXT,
      refunded_cents INTEGER DEFAULT 0, created_at TEXT
    );
    CREATE TABLE ingestion_cursors (
      stream TEXT PRIMARY KEY, cursor_date TEXT, cursor_offset INTEGER, upstream_total INTEGER,
      ingested_total INTEGER, failed_count INTEGER, coverage_pct REAL, last_run_utc TEXT,
      status TEXT, notes TEXT
    );
    CREATE TABLE harvest_runs (
      run_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, source TEXT,
      records_fetched INTEGER, records_upserted INTEGER, r2_key TEXT, payload_sha256 TEXT,
      status TEXT, error TEXT
    );
    CREATE TABLE mcp_telemetry_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, observed_utc TEXT NOT NULL, event_type TEXT NOT NULL,
      tool_name TEXT, traffic_class TEXT NOT NULL, host_hint TEXT
    );
    CREATE TABLE cp_leases (lease_id TEXT PRIMARY KEY, note TEXT);
    CREATE TABLE cp_distribution (channel_id TEXT PRIMARY KEY, note TEXT);
    CREATE TABLE cp_human_queue (item_id TEXT PRIMARY KEY, note TEXT);
    INSERT INTO motus_events VALUES (
      'susp:1001:MC1:20261215','suspension_notice','1001','MC1','Alpha Freight LLC','Property',
      '2026-12-15','2026-12-30','Involuntary Suspension','Dallas','TX','75201',12,14,'2020-01-01','N',
      750000,750000,'Progressive',NULL,'N','2026-12-15T12:00:00Z','2026-12-15T12:00:00Z','sha_a','r2/a'
    );
    INSERT INTO motus_events VALUES (
      'susp:2002:MC2:20261216','suspension_notice','2002','MC2','Bravo Logistics LLC','Property',
      '2026-12-16','2026-12-31','Involuntary Suspension','Reno','NV','89501',8,9,'2021-01-01','N',
      750000,750000,'Canal',NULL,'N','2026-12-16T12:00:00Z','2026-12-16T12:00:00Z','sha_b','r2/b'
    );
    INSERT INTO form_d_filings VALUES (
      '0001234567-26-000001','1234567','2026-12-18','D','Acme Capital LP','LP','NY','New York',
      'Pooled Investment Fund',25000000,5000000,250000,'2026-12-01','Jane Doe','N',
      'https://www.sec.gov/example.xml','2026-12-18T12:00:00Z','sha_fd','r2/fd'
    );
    INSERT INTO federal_awards VALUES (
      'AWD-1','Apex Defense LLC','2026-12-19',1250000,'Dept of Defense','VA','541512','Support',
      '2026-12-19T12:00:00Z','sha_aw','r2/aw'
    );
    INSERT INTO ingestion_cursors VALUES
      ('fmcsa_motus_events','2026-12-21',2,2,2,0,100,'2026-12-21T12:00:00Z','complete','ok'),
      ('sec_form_d','2026-12-21',1,1,1,0,100,'2026-12-21T12:00:00Z','complete','ok');
    INSERT INTO harvest_runs VALUES
      ('run1','2026-12-21T12:00:00Z','2026-12-21T12:01:00Z','fmcsa_motus_complete',2,2,'r2/a','sha_a','ok',NULL);
  `);
  return db;
}

function makeEnv(db, extras = {}) {
  return {
    HARVEST_SECRET: HARVEST_FIXTURE,
    STRIPE_WEBHOOK_SECRET: SYNTH_SECRET,
    ARCHIVE: {
      async head() { return null; },
      async put() { throw new Error("AEGIS isolated tests must not write archives"); },
    },
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        const makeExec = (args) => ({
          all: async () => ({ results: stmt.all(...args) }),
          first: async () => stmt.get(...args) ?? null,
          run: async () => {
            const info = stmt.run(...args);
            return { meta: { changes: info.changes } };
          },
        });
        return {
          bind: (...args) => makeExec(args),
          all: async () => ({ results: stmt.all() }),
          first: async () => stmt.get() ?? null,
          run: async () => {
            const info = stmt.run();
            return { meta: { changes: info.changes } };
          },
        };
      },
    },
    ...extras,
  };
}

function insertPaid(db, { sessionId, token, sku, email, customInput, amount, status = "paid", refunded = 0 }) {
  db.prepare(
    "INSERT INTO realized_payments VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?)",
  ).run(sessionId, "evt_" + sessionId, "pi_" + sessionId, sku, amount, "usd", status, email, customInput, token, refunded, "2026-12-24T00:00:00Z");
}

function fetchWorker(env, path, init) {
  return worker.fetch(new Request("https://signals.estcheck.com" + path, init), env);
}

function signStripe(payload, secret, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

function assertNoSensitiveLeak(text, extras = []) {
  const haystack = String(text);
  for (const needle of [SYNTH_EMAIL_A, SYNTH_EMAIL_B, SYNTH_SECRET, HARVEST_FIXTURE, "tok_aegis_a", "tok_aegis_b", ...extras]) {
    assert.equal(haystack.includes(needle), false, `sensitive value leaked: ${needle}`);
  }
}

test("harvest POST rejects missing, empty, and wrong bearer secrets without archive writes", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const cases = [
    {},
    { authorization: "Bearer " },
    { authorization: "Bearer wrong-secret" },
    { authorization: HARVEST_FIXTURE },
  ];
  for (const headers of cases) {
    const res = await fetchWorker(env, "/api/harvest?source=motus", { method: "POST", headers });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "unauthorized");
  }
  const missingSecretEnv = makeEnv(db, { HARVEST_SECRET: "" });
  const res = await fetchWorker(missingSecretEnv, "/api/harvest", {
    method: "POST",
    headers: { authorization: "Bearer " + HARVEST_FIXTURE },
  });
  assert.equal(res.status, 401);
});

test("GET harvest and unsigned Stripe webhook cannot mutate payment state", async () => {
  const db = createDb();
  const env = makeEnv(db);
  insertPaid(db, {
    sessionId: "cs_aegis_keep",
    token: "tok_aegis_keep",
    sku: "single_entity_dossier_15",
    email: SYNTH_EMAIL_A,
    customInput: "entity_target=USDOT 1001",
    amount: 1500,
  });
  const getHarvest = await fetchWorker(env, "/api/harvest", { method: "GET" });
  assert.equal(getHarvest.status, 404);
  const unsigned = await fetchWorker(env, "/api/stripe-webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "checkout.session.completed", livemode: true }),
  });
  assert.equal(unsigned.status, 400);
  assert.equal(unsigned.headers.get("cache-control"), "private, no-store");
  assert.equal(db.prepare("SELECT count(*) AS c FROM realized_payments").get().c, 1);
});

test("Stripe webhook rejects missing secret, stale timestamps, and tampered bodies", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const payload = JSON.stringify({
    id: "evt_aegis_stale",
    livemode: true,
    type: "checkout.session.completed",
    data: { object: { id: "cs_aegis_stale", payment_status: "paid" } },
  });

  const noSecret = await fetchWorker(makeEnv(db, { STRIPE_WEBHOOK_SECRET: "" }), "/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": signStripe(payload, SYNTH_SECRET) },
    body: payload,
  });
  assert.equal(noSecret.status, 400);

  const staleTs = Math.floor(Date.now() / 1000) - 400;
  const stale = await fetchWorker(env, "/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": signStripe(payload, SYNTH_SECRET, staleTs) },
    body: payload,
  });
  assert.equal(stale.status, 400);

  const tampered = await fetchWorker(env, "/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": signStripe(payload, SYNTH_SECRET) },
    body: payload.replace("cs_aegis_stale", "cs_aegis_tampered"),
  });
  assert.equal(tampered.status, 400);
  assert.equal(db.prepare("SELECT count(*) AS c FROM realized_payments").get().c, 0);
});

test("non-live Stripe events are ignored and do not create entitlements", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const payload = JSON.stringify({
    id: "evt_aegis_testmode",
    livemode: false,
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_aegis_testmode",
        payment_status: "paid",
        status: "complete",
        mode: "payment",
        payment_link: "plink_1UnpBaJ19ihkTI27LmQe713O",
        amount_total: 1500,
        currency: "usd",
        metadata: { offer: "single_entity_dossier_15", product_family: "dws_public_signals" },
        customer_details: { email: SYNTH_EMAIL_A },
      },
    },
  });
  const res = await fetchWorker(env, "/api/stripe-webhook", {
    method: "POST",
    headers: { "stripe-signature": signStripe(payload, SYNTH_SECRET) },
    body: payload,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ignored, "non_live_event");
  assert.equal(db.prepare("SELECT count(*) AS c FROM realized_payments").get().c, 0);
});

test("paid fulfillment tokens isolate two synthetic buyers and omit customer emails", async () => {
  const db = createDb();
  const env = makeEnv(db);
  insertPaid(db, {
    sessionId: "cs_aegis_a",
    token: "tok_aegis_a",
    sku: "single_entity_dossier_15",
    email: SYNTH_EMAIL_A,
    customInput: "entity_target=USDOT 1001",
    amount: 1500,
  });
  insertPaid(db, {
    sessionId: "cs_aegis_b",
    token: "tok_aegis_b",
    sku: "single_entity_dossier_15",
    email: SYNTH_EMAIL_B,
    customInput: "entity_target=USDOT 2002",
    amount: 1500,
  });

  const pageA = await fetchWorker(env, "/fulfill?session_id=cs_aegis_a");
  assert.equal(pageA.status, 200);
  assert.equal(pageA.headers.get("cache-control"), "private, no-store");
  assert.equal(pageA.headers.get("referrer-policy"), "no-referrer");
  const htmlA = await pageA.text();
  assert.match(htmlA, /USDOT 1001/);
  assert.doesNotMatch(htmlA, /USDOT 2002/);
  // The authorized buyer page must keep its own download token so fulfillment still works.
  assert.match(htmlA, /tok_aegis_a/);
  assert.doesNotMatch(htmlA, /tok_aegis_b/);
  assert.equal(htmlA.includes(SYNTH_EMAIL_A), false);
  assert.equal(htmlA.includes(SYNTH_EMAIL_B), false);
  assert.equal(htmlA.includes(SYNTH_SECRET), false);
  assert.equal(htmlA.includes(HARVEST_FIXTURE), false);

  const dlA = await fetchWorker(env, "/fulfill/download?token=tok_aegis_a&format=json");
  assert.equal(dlA.status, 200);
  assert.equal(dlA.headers.get("cache-control"), "private, no-store");
  const bodyA = await dlA.json();
  assert.equal(bodyA.reference, "USDOT 1001");
  assert.ok(bodyA.rows.every((r) => String(r.usdot_number) === "1001"));
  assertNoSensitiveLeak(JSON.stringify(bodyA));

  const dlB = await fetchWorker(env, "/fulfill/download?token=tok_aegis_b&format=json");
  const bodyB = await dlB.json();
  assert.equal(bodyB.reference, "USDOT 2002");
  assert.ok(bodyB.rows.every((r) => String(r.usdot_number) === "2002"));

  const stolen = await fetchWorker(env, "/fulfill/download?token=tok_aegis_missing&format=json");
  assert.equal(stolen.status, 403);
  const unpaid = await fetchWorker(env, "/fulfill?session_id=cs_aegis_unknown");
  assert.equal(unpaid.status, 202);
});

test("refunded, disputed, and unpaid synthetic orders cannot download", async () => {
  const db = createDb();
  const env = makeEnv(db);
  insertPaid(db, {
    sessionId: "cs_aegis_refund",
    token: "tok_aegis_refund",
    sku: "motus_daily_feed_79mo",
    email: SYNTH_EMAIL_A,
    customInput: null,
    amount: 7900,
    refunded: 7900,
  });
  insertPaid(db, {
    sessionId: "cs_aegis_dispute",
    token: "tok_aegis_dispute",
    sku: "motus_daily_feed_79mo",
    email: SYNTH_EMAIL_A,
    customInput: null,
    amount: 7900,
    status: "disputed",
  });
  insertPaid(db, {
    sessionId: "cs_aegis_unpaid",
    token: "tok_aegis_unpaid",
    sku: "motus_daily_feed_79mo",
    email: SYNTH_EMAIL_A,
    customInput: null,
    amount: 7900,
    status: "unpaid",
  });
  for (const token of ["tok_aegis_refund", "tok_aegis_dispute", "tok_aegis_unpaid"]) {
    const res = await fetchWorker(env, `/fulfill/download?token=${token}&stream=motus&format=json`);
    assert.equal(res.status, 403, token);
  }
  assert.equal((await fetchWorker(env, "/fulfill?session_id=cs_aegis_refund")).status, 403);
  assert.equal((await fetchWorker(env, "/fulfill?session_id=cs_aegis_dispute")).status, 403);
});

test("fulfillment HTML escapes synthetic script payloads in checkout custom input", async () => {
  const db = createDb();
  const env = makeEnv(db);
  insertPaid(db, {
    sessionId: "cs_aegis_xss",
    token: "tok_aegis_xss",
    sku: "single_entity_dossier_15",
    email: SYNTH_EMAIL_A,
    customInput: 'entity_target=<script>alert(1)</script>',
    amount: 1500,
  });
  const html = await (await fetchWorker(env, "/fulfill?session_id=cs_aegis_xss")).text();
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});

test("public status, funnel, control-plane, MCP, and samples omit buyer emails and secrets", async () => {
  const db = createDb();
  const env = makeEnv(db);
  insertPaid(db, {
    sessionId: "cs_aegis_pub",
    token: "tok_aegis_a",
    sku: "single_entity_dossier_15",
    email: SYNTH_EMAIL_A,
    customInput: "entity_target=USDOT 1001",
    amount: 1500,
  });

  for (const path of ["/api/status", "/api/funnel", "/api/control-plane", "/api/motus/sample.json", "/api/form-d/sample.json"]) {
    const res = await fetchWorker(env, path);
    assert.equal(res.status, 200, path);
    assertNoSensitiveLeak(await res.text());
  }

  const mcp = await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_archive_status", arguments: {} } }),
  });
  assert.equal(mcp.status, 200);
  assertNoSensitiveLeak(await mcp.text());
});

test("MCP tools are advertised read-only and unknown tools cannot trigger harvest or billing", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const listed = await (await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).json();
  assert.ok(listed.result.tools.length >= 7);
  for (const tool of listed.result.tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
  }

  const unknown = await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "harvest_all_and_refund", arguments: { usdot: "1001" } },
    }),
  });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.message, "Unknown tool");

  const parseErr = await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not-json",
  });
  assert.equal(parseErr.status, 400);
});

test("MCP coverage check returns counts only and SQL-like arguments stay parameterized", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const coverage = await (await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_dossier_coverage", arguments: { target: "USDOT 1001" } },
    }),
  })).json();
  const payload = JSON.parse(coverage.result.content[0].text);
  assert.equal(payload.reference, "USDOT 1001");
  assert.equal(payload.coverage[0].count, 1);
  assert.equal("rows" in payload, false);

  const injected = await (await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "query_motus_events", arguments: { event_type: "suspension_notice' OR 1=1 --", limit: 10 } },
    }),
  })).json();
  const rows = JSON.parse(injected.result.content[0].text);
  assert.equal(rows.count, 0);
  assert.equal(db.prepare("SELECT count(*) AS c FROM motus_events").get().c, 2);
});

test("telemetry stores sanitized tool names and never stores IP, email, or query strings", async () => {
  const db = createDb();
  const env = makeEnv(db);
  await fetchWorker(env, "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0",
      "cf-connecting-ip": "203.0.113.77",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "query_form_d_filings", arguments: { industry: "Technology", secret: SYNTH_EMAIL_A } },
    }),
  });
  const rows = db.prepare("SELECT * FROM mcp_telemetry_events").all();
  assert.ok(rows.length >= 1);
  const blob = JSON.stringify(rows);
  assert.equal(blob.includes("203.0.113.77"), false);
  assert.equal(blob.includes(SYNTH_EMAIL_A), false);
  assert.equal(blob.includes("Technology"), false);
  assert.equal(rows[0].tool_name, "query_form_d_filings");
});

test("search rate limit allows 120 requests per IP per minute and returns 429 afterwards", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const headers = { "cf-connecting-ip": "198.51.100.20" };
  let lastOk;
  for (let i = 0; i < 120; i++) {
    lastOk = await fetchWorker(env, "/api/form-d/search?limit=1", { headers });
    assert.equal(lastOk.status, 200, `request ${i + 1}`);
  }
  assert.equal(lastOk.headers.get("x-ratelimit-limit"), "120");
  assert.equal(lastOk.headers.get("x-ratelimit-remaining"), "0");
  const blocked = await fetchWorker(env, "/api/form-d/search?limit=1", { headers });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).error, "rate_limit_exceeded");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);

  const otherIp = await fetchWorker(env, "/api/form-d/search?limit=1", {
    headers: { "cf-connecting-ip": "198.51.100.21" },
  });
  assert.equal(otherIp.status, 200);
});

test("search rate limiting fails open when the rate-limit table cannot be written", async () => {
  const db = createDb();
  const base = makeEnv(db);
  const env = {
    ...base,
    DB: {
      prepare(sql) {
        if (String(sql).includes("search_rate_limits")) {
          throw new Error("synthetic_rate_limit_store_unavailable");
        }
        return base.DB.prepare(sql);
      },
    },
  };
  const res = await fetchWorker(env, "/api/awards/search?limit=1", {
    headers: { "cf-connecting-ip": "198.51.100.22" },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test("public HTML search forms escape query parameters", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const html = await (await fetchWorker(env, "/form-d?state=%3Cscript%3Ealert(1)%3C/script%3E")).text();
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /value='<script>alert\(1\)<\/script>'/);
});

test("tracked continuation remains allowlisted and rejects attacker-controlled SKUs", async () => {
  const blocked = resolveTrackedContinueRedirect({
    sku: "https://evil.example/steal",
    continuationId: "cid_aegis_ok_123456",
    pay: {
      dossier_15: "https://buy.stripe.com/dossier",
      backfill_49: "https://buy.stripe.com/backfill",
      motus_79mo: "https://buy.stripe.com/motus",
      formd_99mo: "https://buy.stripe.com/formd",
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(sanitizeContinuationId("buyer-a@example.test"), null);
  assert.equal(sanitizeContinuationId("cid_ok_123456"), "cid_ok_123456");

  const db = createDb();
  const env = makeEnv(db);
  const res = await fetchWorker(env, "/go/continue?sku=https://evil.example&cid=cid_ok_123456");
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
});

test("sample CSV fixtures omit phone, email, SSN, EIN, and policy-number columns", () => {
  const files = [
    "samples/fmcsa-motus-sample-2026-12-18.csv",
    "samples/fmcsa-bmc35-pending-2026-12-18.csv",
    "samples/sec-formd-sample-2026-12-18.csv",
    "samples/usaspending-awards-2026-12-18.csv",
  ];
  const forbidden = /(^|,)(phone|email|ssn|ein|policy_no|customer_email)(,|$)/i;
  for (const file of files) {
    const header = readFileSync(join(ROOT, file), "utf8").split(/\r?\n/, 1)[0];
    assert.equal(forbidden.test(header), false, file + " header " + header);
  }
});

test("invalid USDOT lookups fail closed without querying unrelated archive rows", async () => {
  const db = createDb();
  const env = makeEnv(db);
  const res = await fetchWorker(env, "/api/dot/not-a-dot");
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_usdot");
});
