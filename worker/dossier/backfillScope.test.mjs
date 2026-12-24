import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { MAX_BACKFILL_ROWS, parseCustomBackfillScope } from "../src/backfillScope.js";

function createTestEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE motus_events(usdot_number TEXT, legal_name TEXT, phy_state TEXT, event_date TEXT, event_type TEXT, power_units INTEGER, source_sha256 TEXT);
    CREATE TABLE motus_pending_cancellations(usdot_number TEXT, legal_name TEXT, phy_state TEXT, cancl_effective_date TEXT, insurance_company_name TEXT, power_units INTEGER);
    CREATE TABLE form_d_filings(cik TEXT, entity_name TEXT, state TEXT, file_date TEXT, industry_group TEXT, total_offering_usd REAL);
    CREATE TABLE federal_awards(award_id TEXT, recipient_name TEXT, state_code TEXT, start_date TEXT, naics_code TEXT, awarding_agency TEXT, award_amount_usd REAL);
    CREATE TABLE realized_payments(
      checkout_session_id TEXT PRIMARY KEY,
      stripe_event_id TEXT,
      payment_intent_id TEXT,
      product_sku TEXT,
      amount_cents INTEGER,
      currency TEXT,
      payment_status TEXT,
      customer_email TEXT,
      custom_input TEXT,
      fulfillment_token TEXT,
      fulfilled_at TEXT,
      refunded_cents INTEGER,
      created_at TEXT
    );
    INSERT INTO motus_events VALUES
      ('1001', '=EVIL_FORMULA_CARRIER', 'TX', '2026-12-05', 'suspension_notice', 12, 'sha_tx_1'),
      ('1002', 'Lone Star Freight', 'TX', '2026-12-15', 'new_authority', 4, 'sha_tx_2'),
      ('1003', 'Golden State Haulers', 'CA', '2026-12-10', 'suspension_notice', 8, 'sha_ca_1'),
      ('1004', 'Old TX Carrier', 'TX', '2026-12-01', 'suspension_notice', 2, 'sha_tx_0');
    INSERT INTO motus_pending_cancellations VALUES
      ('2001', 'Apex Carrier', 'FL', '2026-12-20', 'Progressive', 15),
      ('2002', 'Other Carrier', 'OH', '2026-12-28', 'Geico', 3);
    INSERT INTO form_d_filings VALUES
      ('0001234', 'Delta Fund LP', 'NY', '2026-12-12', 'Pooled Investment Fund', 5000000),
      ('0005678', 'Beta Tech Inc', 'CA', '2026-12-18', 'Technology', 1200000);
    INSERT INTO federal_awards VALUES
      ('AWD-1', 'GovCon Alpha', 'VA', '2026-12-11', '541512', 'Department of Defense', 2500000),
      ('AWD-2', 'GovCon Beta', 'MD', '2026-12-19', '236220', 'GSA', 800000);
  `);

  const env = {
    DB: {
      prepare(q) {
        const stmt = db.prepare(q);
        return {
          bind(...args) {
            return {
              all: async () => ({ results: stmt.all(...args) }),
              first: async () => stmt.get(...args) ?? null,
              run: async () => stmt.run(...args),
            };
          },
          all: async () => ({ results: stmt.all() }),
          first: async () => stmt.get() ?? null,
          run: async () => stmt.run(),
        };
      },
    },
  };
  return { db, env };
}

function insertOrder(db, { sessionId, token, sku = "custom_backfill_extract_49", status = "paid", refunded = 0, customInput = null, fulfilledAt = null, amountCents = 4900 }) {
  db.prepare(
    "INSERT INTO realized_payments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run(sessionId, "evt_" + sessionId, "pi_" + sessionId, sku, amountCents, "usd", status, "buyer@example.com", customInput, token, fulfilledAt, refunded, "2026-12-23T00:00:00Z");
}

async function reqWorker(env, path) {
  return worker.fetch(new Request("https://signals.estcheck.com" + path), env);
}

test("1. Scope validation rejects blank, ambiguous, unsupported, calendar-invalid, inverted, and stream-only requests", () => {
  assert.equal(parseCustomBackfillScope("").ok, false);
  assert.equal(parseCustomBackfillScope(null).ok, false);
  assert.equal(parseCustomBackfillScope("scope=motus").ok, false, "stream alone without date/filter must fail closed");
  assert.equal(parseCustomBackfillScope("scope=motus and formd 2026-12-01..2026-12-15").ok, false, "ambiguous multi-stream rejected");
  assert.equal(parseCustomBackfillScope("stream=unknown_feed; from=2026-12-01; to=2026-12-10").ok, false);
  assert.equal(parseCustomBackfillScope("stream=motus; from=2026-02-30; to=2026-03-05").ok, false, "impossible calendar date rejected");
  assert.equal(parseCustomBackfillScope("stream=motus; from=2026-12-20; to=2026-12-10").ok, false, "inverted range rejected");
  assert.equal(parseCustomBackfillScope("stream=motus; naics=5415; from=2026-12-01").ok, false, "mismatched stream filter rejected");

  const valid = parseCustomBackfillScope("backfill_scope=motus state=TX 2026-12-05..2026-12-15");
  assert.equal(valid.ok, true);
  assert.equal(valid.scope.stream, "motus");
  assert.equal(valid.scope.state, "TX");
  assert.equal(valid.scope.fromDate, "2026-12-05");
  assert.equal(valid.scope.toDate, "2026-12-15");
});

test("2. Requested datasets, date boundaries, CSV formula neutralization, and idempotent customer delivery", async () => {
  const { db, env } = createTestEnv();

  // MOTUS TX 2026-12-05..2026-12-15 -> matches 1001 & 1002 only (excludes 1003 CA and 1004 2026-12-01)
  insertOrder(db, { sessionId: "cs_motus", token: "tok_motus", customInput: "scope=motus state=TX 2026-12-05..2026-12-15" });

  // /fulfill HTML page shows ONLY scoped links and private no-store headers
  const pageRes = await reqWorker(env, "/fulfill?session_id=cs_motus");
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("cache-control"), "private, no-store");
  const html = await pageRes.text();
  assert.match(html, /stream=motus; dates=2026-12-05\.\.2026-12-15; state=TX/);
  assert.match(html, /Download Scoped CSV/);
  assert.doesNotMatch(html, /stream=formd/, "must not expose other datasets");

  // JSON scoped export
  const jsonRes = await reqWorker(env, "/fulfill/download?token=tok_motus&format=json");
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get("cache-control"), "private, no-store");
  const payload = await jsonRes.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.stream, "motus");
  assert.equal(payload.complete_for_scope, true);
  assert.equal(payload.total_matched, 2);
  assert.equal(payload.count, 2);
  assert.deepEqual(payload.rows.map((r) => r.usdot_number).sort(), ["1001", "1002"]);

  const firstFulfilledAt = db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_motus").fulfilled_at;
  assert.ok(firstFulfilledAt, "fulfilled_at stamped after complete scoped delivery");

  // CSV scoped export: formula neutralization + idempotency (preserves original fulfilled_at)
  const csvRes = await reqWorker(env, "/fulfill/download?token=tok_motus&format=csv");
  assert.equal(csvRes.status, 200);
  assert.equal(csvRes.headers.get("x-dws-total-matched"), "2");
  const csvText = await csvRes.text();
  assert.match(csvText, /'=EVIL_FORMULA_CARRIER/, "leading = must be formula-escaped");
  assert.doesNotMatch(csvText, /Golden State Haulers/, "non-TX row must not leak");
  assert.doesNotMatch(csvText, /Old TX Carrier/, "out-of-range date row must not leak");

  const secondFulfilledAt = db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_motus").fulfilled_at;
  assert.equal(secondFulfilledAt, firstFulfilledAt, "idempotent download preserves initial fulfilled_at");

  // Exercise the other 3 streams: bmc35, formd, awards
  insertOrder(db, { sessionId: "cs_bmc", token: "tok_bmc", customInput: "stream=bmc35; state=FL; from_date=2026-12-20; to_date=2026-12-25" });
  const bmcData = await (await reqWorker(env, "/fulfill/download?token=tok_bmc&format=json")).json();
  assert.equal(bmcData.count, 1);
  assert.equal(bmcData.rows[0].usdot_number, "2001");

  insertOrder(db, { sessionId: "cs_formd", token: "tok_formd", customInput: "stream=formd; state=CA; from_date=2026-12-12; to_date=2026-12-20" });
  const formdData = await (await reqWorker(env, "/fulfill/download?token=tok_formd&format=json")).json();
  assert.equal(formdData.count, 1);
  assert.equal(formdData.rows[0].cik, "0005678");

  insertOrder(db, { sessionId: "cs_awards", token: "tok_awards", customInput: "stream=awards; naics=5415; from_date=2026-12-11; to_date=2026-12-20" });
  const awardsData = await (await reqWorker(env, "/fulfill/download?token=tok_awards&format=json")).json();
  assert.equal(awardsData.count, 1);
  assert.equal(awardsData.rows[0].award_id, "AWD-1");
});

test("3. Rejects unauthorized scope expansion via URL query parameters without marking fulfilled", async () => {
  const { db, env } = createTestEnv();
  insertOrder(db, { sessionId: "cs_exp", token: "tok_exp", customInput: "scope=motus state=TX 2026-12-05..2026-12-15" });

  // Attempt to switch stream to formd
  const r1 = await reqWorker(env, "/fulfill/download?token=tok_exp&stream=formd&format=json");
  assert.equal(r1.status, 403);
  assert.equal((await r1.json()).error, "unauthorized_scope_expansion");

  // Attempt to override state or widen dates via query params
  const r2 = await reqWorker(env, "/fulfill/download?token=tok_exp&state=CA&format=json");
  assert.equal(r2.status, 403);
  assert.equal((await r2.json()).error, "unauthorized_scope_expansion");

  const r3 = await reqWorker(env, "/fulfill/download?token=tok_exp&all=1&format=json");
  assert.equal(r3.status, 403);

  assert.equal(db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_exp").fulfilled_at, null);
});

test("4. Date boundary coverage guard, failure recovery, payment binding, and completeness cap", async () => {
  const { db, env } = createTestEnv();

  // Requested date precedes earliest archived date (2026-12-01) -> 422, not fulfilled
  insertOrder(db, { sessionId: "cs_early", token: "tok_early", customInput: "scope=motus state=TX 2025-01-01..2026-12-15" });
  const earlyRes = await reqWorker(env, "/fulfill/download?token=tok_early&format=json");
  assert.equal(earlyRes.status, 422);
  const earlyJson = await earlyRes.json();
  assert.equal(earlyJson.error, "requested_scope_exceeds_archive_coverage");
  assert.equal(earlyJson.archive_bounds.earliest_date, "2026-12-01");
  assert.equal(db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_early").fulfilled_at, null);

  // Blank scope -> /fulfill shows SCOPE REVIEW REQUIRED; /fulfill/download returns 422 & never marks fulfilled
  insertOrder(db, { sessionId: "cs_blank", token: "tok_blank", customInput: "" });
  const blankPage = await (await reqWorker(env, "/fulfill?session_id=cs_blank")).text();
  assert.match(blankPage, /SCOPE REVIEW REQUIRED/);
  const blankDl = await reqWorker(env, "/fulfill/download?token=tok_blank&format=json");
  assert.equal(blankDl.status, 422);
  assert.equal(db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_blank").fulfilled_at, null);

  // Failure recovery: initially 0 matching rows -> 422 (fulfilled_at stays NULL); after matching row ingested -> 200 & fulfilled!
  insertOrder(db, { sessionId: "cs_recov", token: "tok_recov", customInput: "stream=motus; state=WA; from_date=2026-12-05; to_date=2026-12-20" });
  const missRes = await reqWorker(env, "/fulfill/download?token=tok_recov&format=json");
  assert.equal(missRes.status, 422);
  assert.equal((await missRes.json()).error, "no_matching_archived_records");
  assert.equal(db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_recov").fulfilled_at, null);

  db.prepare("INSERT INTO motus_events VALUES ('9999','Pacific Line','WA','2026-12-12','new_authority',5,'sha_wa')").run();
  const okAfter = await reqWorker(env, "/fulfill/download?token=tok_recov&format=json");
  assert.equal(okAfter.status, 200);
  assert.equal((await okAfter.json()).count, 1);
  assert.ok(db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token = ?").get("tok_recov").fulfilled_at);

  // Refunded order rejected with 403
  insertOrder(db, { sessionId: "cs_ref", token: "tok_ref", refunded: 4900, customInput: "scope=motus state=TX 2026-12-05..2026-12-15" });
  assert.equal((await reqWorker(env, "/fulfill/download?token=tok_ref&format=json")).status, 403);

  // Completeness cap guard: synthetic DB returning count > MAX_BACKFILL_ROWS fails closed 422 without truncating
  const cappedEnv = {
    DB: {
      prepare(sql) {
        const exec = () => {
          if (sql.includes("FROM realized_payments")) {
            return {
              checkout_session_id: "cs_cap",
              fulfillment_token: "tok_cap",
              product_sku: "custom_backfill_extract_49",
              payment_status: "paid",
              refunded_cents: 0,
              custom_input: "stream=motus; state=TX; from_date=2026-12-05; to_date=2026-12-15",
            };
          }
          if (sql.includes("total_archive")) return { total_archive: MAX_BACKFILL_ROWS + 200, earliest_date: "2026-12-01", latest_date: "2026-12-23" };
          if (sql.includes("count(*) AS c")) return { c: MAX_BACKFILL_ROWS + 1 };
          throw new Error("Unexpected query after completeness cap failure: " + sql);
        };
        return {
          bind: () => ({ first: async () => exec(), all: async () => ({ results: [] }), run: async () => { throw new Error("Must not stamp fulfilled_at!"); } }),
          first: async () => exec(),
        };
      },
    },
  };
  const capRes = await reqWorker(cappedEnv, "/fulfill/download?token=tok_cap&format=json");
  assert.equal(capRes.status, 422);
  assert.equal((await capRes.json()).error, "scope_exceeds_single_export_cap");
});
