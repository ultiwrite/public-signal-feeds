import worker from "../src/index.js";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

const db = new DatabaseSync(":memory:");
db.exec(`
CREATE TABLE form_d_filings (
  accession_no TEXT PRIMARY KEY,
  cik TEXT,
  file_date TEXT,
  form_type TEXT,
  entity_name TEXT,
  entity_type TEXT,
  state TEXT,
  city TEXT,
  industry_group TEXT,
  total_offering_usd REAL,
  total_sold_usd REAL,
  min_investment_usd REAL,
  first_sale_date TEXT,
  lead_related_person TEXT,
  has_sales_comp INTEGER,
  edgar_url TEXT,
  first_observed_utc TEXT,
  source_sha256 TEXT,
  r2_key TEXT
);
CREATE TABLE motus_events (
  event_key TEXT PRIMARY KEY,
  event_type TEXT,
  usdot_number TEXT,
  docket_number TEXT,
  legal_name TEXT,
  op_auth_type TEXT,
  event_date TEXT,
  effective_date TEXT,
  event_desc TEXT,
  phy_city TEXT,
  phy_state TEXT,
  phy_zip TEXT,
  power_units INTEGER,
  total_drivers INTEGER,
  add_date TEXT,
  hm_ind TEXT,
  min_cov_amount REAL,
  bipd_file REAL,
  incumbent_insurer TEXT,
  cancl_effective_date TEXT,
  undeliverable_mail TEXT,
  first_observed_utc TEXT,
  last_seen_utc TEXT,
  source_sha256 TEXT,
  r2_key TEXT
);
CREATE TABLE motus_pending_cancellations (
  cancel_key TEXT PRIMARY KEY,
  usdot_number TEXT,
  docket_number TEXT,
  legal_name TEXT,
  phy_city TEXT,
  phy_state TEXT,
  phy_zip TEXT,
  power_units INTEGER,
  add_date TEXT,
  hm_ind TEXT,
  ins_form_code TEXT,
  ins_type_desc TEXT,
  policy_no TEXT,
  insurance_company_name TEXT,
  max_cov_amount REAL,
  effective_date TEXT,
  cancl_effective_date TEXT,
  first_observed_utc TEXT,
  last_seen_utc TEXT,
  source_sha256 TEXT,
  r2_key TEXT
);
CREATE TABLE federal_awards (
  award_id TEXT PRIMARY KEY,
  recipient_name TEXT,
  start_date TEXT,
  award_amount_usd REAL,
  awarding_agency TEXT,
  state_code TEXT,
  naics_code TEXT,
  description TEXT,
  first_observed_utc TEXT,
  source_sha256 TEXT,
  r2_key TEXT
);
CREATE TABLE ingestion_cursors (
  stream TEXT PRIMARY KEY,
  cursor_date TEXT,
  cursor_offset INTEGER,
  upstream_total INTEGER,
  ingested_total INTEGER,
  failed_count INTEGER,
  coverage_pct REAL,
  last_run_utc TEXT,
  status TEXT,
  notes TEXT
);

INSERT INTO form_d_filings VALUES
  ('0001-26-0001','12345','2026-12-20','D','Apex Sovereign Capital LP','Limited Partnership','TEXAS','Austin','Pooled Investment Fund',15000000,5000000,100000,'2026-12-01','Jane Doe',0,'https://sec.gov/1','2026-12-20T12:00:00Z','sha_fd_1','r2/fd/1'),
  ('0001-26-0002','12345','2026-12-18','D/A','Apex Sovereign Capital LP','Limited Partnership','TEXAS','Austin','Pooled Investment Fund',25000000,12000000,100000,'2026-12-01','Jane Doe',1,'https://sec.gov/2','2026-12-18T12:00:00Z','sha_fd_2','r2/fd/2'),
  ('0001-26-0003','99999','2026-12-15','D','Beacon MedTech Inc','Corporation','CALIFORNIA','San Diego','Health Care',3500000,3500000,25000,'2026-12-10','John Smith',0,'https://sec.gov/3','2026-12-15T12:00:00Z','sha_fd_3','r2/fd/3');

INSERT INTO motus_events VALUES
  ('susp:2792286:MC100:20261220','suspension_notice','2792286','MC100','RED RIVER FREIGHT LLC','COMMON','2026-12-20','2027-01-19','Involuntary Suspension','Dallas','TX','75201',24,28,'2019-03-01','N',750000,1,'PROGRESSIVE COMMERCIAL','2027-01-15','N','2026-12-20T09:00:00Z','2026-12-21T09:00:00Z','sha_m_1','r2/m/1'),
  ('auth:3881122:MC200:20261217','new_authority','3881122','MC200','SIERRA COLD CHAIN INC','CONTRACT','2026-12-17','2026-12-17','Authority Granted','Reno','NV','89501',8,10,'2026-12-01','N',1000000,1,'NORTHLAND INS',NULL,'N','2026-12-17T09:00:00Z','2026-12-21T09:00:00Z','sha_m_2','r2/m/2');

INSERT INTO motus_pending_cancellations VALUES
  ('2792286:POL1:20270115','2792286','MC100','RED RIVER FREIGHT LLC','Dallas','TX','75201',24,'2019-03-01','N','91X','BIPD','POL1','PROGRESSIVE COMMERCIAL',1000000,'2026-01-15','2027-01-15','2026-12-20T09:00:00Z','2026-12-21T09:00:00Z','sha_b_1','r2/b/1');

INSERT INTO federal_awards VALUES
  ('CONT-001','ATLAS BRIDGE INFRASTRUCTURE LLC','2026-12-19',4250000,'Department of Transportation','TX','237310','Highway bridge seismic retrofit','2026-12-19T12:00:00Z','sha_a_1','r2/a/1'),
  ('CONT-002','PACIFIC CYBER DEFENSE CORP','2026-12-14',1200000,'Department of Defense','VA','541512','Zero-trust enclave engineering','2026-12-14T12:00:00Z','sha_a_2','r2/a/2');

INSERT INTO ingestion_cursors VALUES
  ('sec_form_d','2026-12-21',3,3,3,0,100,'2026-12-21T12:00:00Z','complete','100% drained'),
  ('fmcsa_motus_events','2026-12-21',2,2,2,0,100,'2026-12-21T12:00:00Z','complete','100% drained'),
  ('fmcsa_bmc35_pending','2026-12-21',1,10,1,0,10,'2026-12-21T12:00:00Z','draining','offset=1/10'),
  ('usaspending_awards_250k_25m','2026-12-21',2,2,2,0,100,'2026-12-21T12:00:00Z','ok','14-day rolling');
`);

function makeEnv(sqliteDb) {
  return {
    DB: {
      prepare(q) {
        const stmt = sqliteDb.prepare(q);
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
}

const env = makeEnv(db);
const get = (path, customEnv = env) =>
  worker.fetch(new Request("https://signals.estcheck.com" + path, { headers: { "cf-connecting-ip": "203.0.113.10" } }), customEnv);

// 1. Form D entity-aware search + pagination + temporal filter
{
  const r = await get("/api/form-d/search?q=Apex&from_date=2026-12-18&to_date=2026-12-21&limit=1&offset=0");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.stream, "sec_form_d");
  assert.equal(body.coverage.isSample, false);
  assert.equal(body.coverage.status, "indexed_historical");
  assert.equal(body.coverage.totalArchiveRecords, 3);
  assert.equal(body.coverage.absentDoesNotEstablishClear, true);
  assert.equal(body.pagination.totalMatched, 2);
  assert.equal(body.pagination.returned, 1);
  assert.equal(body.pagination.hasMore, true);
  assert.equal(body.pagination.nextOffset, 1);
  assert.equal(body.rows[0].accession_no, "0001-26-0001");
  assert.equal(body.rows[0].source_sha256, "sha_fd_1");

  const r2 = await get("/api/form-d/search?q=Apex&from_date=2026-12-18&to_date=2026-12-21&limit=1&offset=1");
  const body2 = await r2.json();
  assert.equal(body2.pagination.hasMore, false);
  assert.equal(body2.pagination.nextOffset, null);
  assert.equal(body2.rows[0].accession_no, "0001-26-0002");
}

// 2. MOTUS search with include_pending_cancellations join
{
  const r = await get("/api/motus/search?q=RED+RIVER&state=TX&include_pending_cancellations=1");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.pagination.totalMatched, 1);
  assert.equal(body.rows[0].usdot_number, "2792286");
  assert.equal(body.pendingCancellations.length, 1);
  assert.equal(body.pendingCancellations[0].insurance_company_name, "PROGRESSIVE COMMERCIAL");
}

// 3. BMC-35 search reports partial_historical honestly when cursor is draining
{
  const r = await get("/api/bmc35/search?state=TX&min_power_units=10");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.coverage.status, "partial_historical");
  assert.equal(body.coverage.cursorStatus, "draining");
  assert.equal(body.rows.length, 1);
}

// 4. Awards search with NAICS prefix + dollar floor
{
  const r = await get("/api/awards/search?naics=237&min_usd=1000000");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.pagination.totalMatched, 1);
  assert.equal(body.rows[0].award_id, "CONT-001");
}

// 5. Strict validation rejects malformed inputs (HTTP 400)
{
  const badDate = await get("/api/form-d/search?from_date=2026-99-99");
  assert.equal(badDate.status, 400);
  const badRange = await get("/api/form-d/search?from_date=2026-12-22&to_date=2026-12-01");
  assert.equal(badRange.status, 400);
  const badLimit = await get("/api/motus/search?limit=999");
  assert.equal(badLimit.status, 400);
  const badUsdot = await get("/api/motus/search?usdot=not-digits");
  assert.equal(badUsdot.status, 400);
  const badNaics = await get("/api/awards/search?naics=ABC");
  assert.equal(badNaics.status, 400);
}

// 6. Honest unavailable state when D1 fails (HTTP 503)
{
  const brokenEnv = {
    DB: {
      prepare() {
        return {
          bind() {
            return {
              all: async () => { throw new Error("D1_TIMEOUT"); },
              first: async () => { throw new Error("D1_TIMEOUT"); },
              run: async () => { throw new Error("D1_TIMEOUT"); },
            };
          },
          first: async () => { throw new Error("D1_TIMEOUT"); },
          run: async () => { throw new Error("D1_TIMEOUT"); },
        };
      },
    },
  };
  const r = await get("/api/awards/search?q=ATLAS", brokenEnv);
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, "unavailable");
  assert.equal(body.coverage.status, "unavailable");
  assert.equal(body.coverage.isSample, false);
}

// 7. Sample endpoints explicitly label isSample: true
{
  const r = await get("/api/form-d/sample.json");
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.isSample, true);
  assert.equal(body.searchEndpoint, "/api/form-d/search");
}

console.log("indexed historical search tests passed (all 7 assertions suites)");

// Public checkout entry points must disclose the server's bounded backfill scope.
for (const [path, stream] of [["/motus", "motus"], ["/form-d", "formd"], ["/awards", "awards"]]) {
  const response = await get(path);
  assert.equal(response.status, 200, path);
  const html = await response.text();
  assert.match(html, /5,000 archived rows/, path);
  assert.ok(html.includes("stream=" + stream + " "), path);
  assert.match(html, /current archive coverage/, path);
  assert.match(html, /required scope at checkout/, path);
  assert.doesNotMatch(html, /Download Full Backfill Extract/, path);
  assert.ok(html.includes("https://buy.stripe.com/eVqbJ2bPE0aygU03Iiak00d"), path);
}
