import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import worker from "../src/index.js";

// Synthetic Stripe responses only; no live provider requests.
let stripeState, priorFetch, stripeCalls;
beforeEach(()=>{
  stripeState="paid"; stripeCalls=0; priorFetch=globalThis.fetch;
  globalThis.fetch=async (raw,opts)=>{
    const u=new URL(raw);
    if(u.origin!=="https://api.stripe.com") return priorFetch(raw,opts);
    stripeCalls++;
    assert.equal(opts.method,"GET"); assert.equal(opts.redirect,"error");
    assert.equal(opts.headers["Stripe-Version"],"2025-06-30.basil");
    if(stripeState==="unavailable") return new Response("",{status:503});
    const start=Math.floor(Date.now()/1000)-86400,end=start+30*86400;
    const key=u.pathname.split("/").at(-1);
    const uid=u.pathname.includes("checkout/sessions")?key.replace(/^cs_live_/,""):key.replace(/^(?:sub_|pi_)/,"");
    const anchor=u.pathname.endsWith("/invoice_payments")?u.searchParams.get("invoice").replace(/^in_/,""):uid;
    const isFormd=/formd|empty|repeat/.test(anchor),cents=isFormd?9900:7900;
    const sku=isFormd?"formd_daily_feed_99mo":"motus_daily_feed_79mo";
    const link=isFormd?"plink_1UnpCNJ19ihkTI27maNqLaby":"plink_1UnpCNJ19ihkTI27eh118hjt";
    const price=isFormd?"price_1UnpBaJ19ihkTI27ShSlUQG1":"price_1UnpBaJ19ihkTI27VrImXHr8";
    const customer="cus_fixture_"+anchor, sub="sub_"+anchor,inv="in_"+anchor, item="si_"+anchor,pi="pi_"+anchor;
    const list=x=>({data:[x],has_more:false});
    let result;
    if(u.pathname.includes("/checkout/sessions/")){
      result={id:key,livemode:true,status:"complete",payment_status:"paid",mode:"subscription",payment_link:link,
        metadata:{offer:sku,product_family:"dws_public_signals"},amount_total:cents,currency:"usd",customer,subscription:sub};
      if(stripeState==="wrong_link") result.payment_link="plink_other";
    } else if(u.pathname.includes("/subscriptions/")){
      const currentEnd=stripeState==="expired"?start:end;
      result={id:sub,livemode:true,customer,status:stripeState==="canceled"?"canceled":"active",cancel_at_period_end:stripeState==="cancel_at_end",
        items:list({id:item,quantity:1,price:{id:price,currency:"usd",unit_amount:cents,recurring:{interval:"month",interval_count:1}},current_period_start:start,current_period_end:currentEnd}),
        latest_invoice:{id:inv,livemode:true,customer,parent:{subscription_details:{subscription:sub}},status:stripeState==="unpaid"?"open":"paid",
          currency:"usd",amount_paid:cents,amount_remaining:0,total:cents,billing_reason:"subscription_cycle",
          lines:list({pricing:{price_details:{price}},currency:"usd",quantity:1,amount:cents,period:{start,end},parent:{subscription_item_details:{subscription:sub,subscription_item:item,proration:false}}})}};
      if(stripeState==="wrong_price") result.items.data[0].price.id="price_other";
      if(stripeState==="wrong_period") result.latest_invoice.lines.data[0].period.end=end+1;
    } else if(u.pathname.endsWith("/invoice_payments")){
      result=list({livemode:true,invoice:inv,status:"paid",amount_paid:cents,currency:"usd",payment:{type:"payment_intent",payment_intent:pi}});
      if(stripeState==="other_invoice") result.data[0].invoice="in_other";
    } else if(u.pathname.includes("/payment_intents/")){
      result={id:pi,livemode:true,customer,status:"succeeded",currency:"usd",amount_received:cents,
        latest_charge:{id:"ch_"+anchor,livemode:true,payment_intent:pi,paid:true,captured:true,currency:"usd",amount:cents,
          amount_refunded:stripeState==="refunded"?100:0,refunded:false,disputed:stripeState==="disputed"}};
    } else throw Error("unexpected Stripe fixture path");
    return Response.json(result);
  };
});
afterEach(()=>{globalThis.fetch=priorFetch;});

function createTestEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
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
      has_sales_comp TEXT,
      edgar_url TEXT,
      first_observed_utc TEXT,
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
    CREATE TABLE realized_payments (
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
      refunded_cents INTEGER DEFAULT 0,
      created_at TEXT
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
    CREATE TABLE harvest_runs (
      run_id TEXT PRIMARY KEY,
      started_at TEXT,
      finished_at TEXT,
      source TEXT,
      records_fetched INTEGER,
      records_upserted INTEGER,
      r2_key TEXT,
      payload_sha256 TEXT,
      status TEXT,
      error TEXT
    );
    CREATE TABLE mcp_telemetry_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observed_utc TEXT NOT NULL,
      event_type TEXT NOT NULL,
      tool_name TEXT,
      traffic_class TEXT NOT NULL,
      host_hint TEXT
    );
  `);

  db.exec(`
    INSERT INTO motus_events VALUES (
      'susp:1001:MC1:20261215','suspension_notice','1001','MC1','=HYPERLINK("http://evil.example","Texas Haulers")','Property',
      '2026-12-15','2026-12-30','Involuntary Suspension','Dallas','TX','75201',12,14,'2020-01-01','N',750000,750000,
      'Progressive','2026-12-30','N','2026-12-15T12:00:00Z','2026-12-15T12:00:00Z','sha_tx_1','r2/motus/1'
    );
    INSERT INTO motus_events VALUES (
      'susp:1002:MC2:20261220','suspension_notice','1002','MC2','California Freight','Property',
      '2026-12-20','2027-01-05','Involuntary Suspension','Los Angeles','CA','90001',8,9,'2021-01-01','N',750000,750000,
      'Canal','2027-01-05','N','2026-12-20T12:00:00Z','2026-12-20T12:00:00Z','sha_ca_1','r2/motus/2'
    );
    INSERT INTO motus_pending_cancellations VALUES (
      '1001:POL1:20261229','1001','MC1','Texas Haulers','Dallas','TX','75201',12,'2020-01-01','N',
      '91X','BIPD','POL1','Progressive',1000000,'2026-01-01','2026-12-29','2026-12-15T12:00:00Z','2026-12-15T12:00:00Z','sha_bmc_1','r2/bmc/1'
    );
    INSERT INTO form_d_filings VALUES (
      '0001234567-26-000001','1234567','2026-12-18','D','Acme Capital LP','Limited Partnership','NY','New York','Pooled Investment Fund',
      25000000,5000000,250000,'2026-12-01','Jane Doe','N','https://www.sec.gov/Archives/edgar/data/1234567/doc.xml',
      '2026-12-18T12:00:00Z','sha_fd_1','r2/fd/1'
    );
    INSERT INTO federal_awards VALUES (
      'AWD-2026-001','Apex Defense LLC','2026-12-19',1250000,'Dept of Defense','VA','541512','Systems integration',
      '2026-12-19T12:00:00Z','sha_aw_1','r2/aw/1'
    );
  `);

  const env = {
    STRIPE_WEBHOOK_SECRET: "whsec_test_integritas_secret_12345",
    STRIPE_FEED_READ_KEY: "rk_"+"live_fixture_only",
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
  };
  return { db, env };
}

function signStripe(payload, secret) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${payload}`).digest("hex");
  return `t=${ts},v1=${sig}`;
}

describe("Public-signal-feeds commercial fulfillment, dispute revocation & agent discoverability (v2.3.2)", () => {
  it("enforces full Stripe webhook -> scoped $49 backfill -> dispute revoke -> dispute won restore -> refund revoke lifecycle", async () => {
    const { db, env } = createTestEnv();

    // 1. Unsigned and forged webhooks rejected with 400 + private no-store
    const unsigned = await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      env,
    );
    assert.equal(unsigned.status, 400);
    assert.equal(unsigned.headers.get("cache-control"), "private, no-store");

    // 2. Signed live checkout.session.completed binds $49 custom backfill scope
    const checkoutPayload = JSON.stringify({
      id: "evt_live_bf_001",
      livemode: true,
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_bf_001",
          payment_intent: "pi_live_bf_001",
          payment_status: "paid",
          status: "complete", mode: "payment", payment_link: "plink_1UnpCNJ19ihkTI27LtlTZUZS",
          amount_total: 4900,
          currency: "usd",
          metadata: { offer: "custom_backfill_extract_49", product_family: "dws_public_signals" },
          customer_details: { email: "buyer@example.com" },
          custom_fields: [{ key: "scope", text: { value: "stream=motus state=TX 2026-12-15..2026-12-20" } }],
        },
      },
    });
    const wh1 = await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(checkoutPayload, env.STRIPE_WEBHOOK_SECRET),
        },
        body: checkoutPayload,
      }),
      env,
    );
    assert.equal(wh1.status, 200);

    // Duplicate webhook stays idempotent (single row, same token)
    const whDup = await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(checkoutPayload, env.STRIPE_WEBHOOK_SECRET),
        },
        body: checkoutPayload,
      }),
      env,
    );
    assert.equal(whDup.status, 200);
    const rec = db.prepare("SELECT * FROM realized_payments WHERE checkout_session_id = ?").get("cs_live_bf_001");
    assert.ok(rec?.fulfillment_token);

    // 3. /fulfill returns private/no-store HTML with exact purchased scope
    const fulfillPage = await worker.fetch(
      new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_bf_001"),
      env,
    );
    assert.equal(fulfillPage.status, 200);
    assert.equal(fulfillPage.headers.get("cache-control"), "private, no-store");
    assert.equal(fulfillPage.headers.get("referrer-policy"), "no-referrer");
    const fulfillHtml = await fulfillPage.text();
    assert.match(fulfillHtml, /motus/i);
    assert.match(fulfillHtml, /TX/);

    // 4. Scoped CSV download enforces TX filter, private/no-store, and neutralizes formula injection
    const csvResp = await worker.fetch(
      new Request(`https://signals.estcheck.com/fulfill/download?token=${rec.fulfillment_token}&format=csv`),
      env,
    );
    assert.equal(csvResp.status, 200);
    assert.equal(csvResp.headers.get("cache-control"), "private, no-store");
    const csvText = await csvResp.text();
    assert.match(csvText, /'=HYPERLINK/);
    assert.doesNotMatch(csvText, /California Freight/);

    // 5. Scope expansion attempt returns HTTP 403
    const expandResp = await worker.fetch(
      new Request(`https://signals.estcheck.com/fulfill/download?token=${rec.fulfillment_token}&state=CA&format=json`),
      env,
    );
    assert.equal(expandResp.status, 403);

    // 6. charge.dispute.created immediately revokes access (HTTP 403 on /fulfill & /fulfill/download)
    const disputeOpen = JSON.stringify({
      id: "evt_disp_open_001",
      livemode: true,
      type: "charge.dispute.created",
      data: { object: { id: "dp_001", payment_intent: "pi_live_bf_001", status: "needs_response" } },
    });
    const whDisp = await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(disputeOpen, env.STRIPE_WEBHOOK_SECRET),
        },
        body: disputeOpen,
      }),
      env,
    );
    assert.equal(whDisp.status, 200);
    const blockedFulfill = await worker.fetch(
      new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_bf_001"),
      env,
    );
    assert.equal(blockedFulfill.status, 403);
    const blockedDownload = await worker.fetch(
      new Request(`https://signals.estcheck.com/fulfill/download?token=${rec.fulfillment_token}&format=json`),
      env,
    );
    assert.equal(blockedDownload.status, 403);

    // 7. charge.dispute.closed (won) restores access when unrefunded
    const disputeWon = JSON.stringify({
      id: "evt_disp_won_001",
      livemode: true,
      type: "charge.dispute.closed",
      data: { object: { id: "dp_001", payment_intent: "pi_live_bf_001", status: "won" } },
    });
    await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(disputeWon, env.STRIPE_WEBHOOK_SECRET),
        },
        body: disputeWon,
      }),
      env,
    );
    const restored = await worker.fetch(
      new Request(`https://signals.estcheck.com/fulfill/download?token=${rec.fulfillment_token}&format=json`),
      env,
    );
    assert.equal(restored.status, 200);

    // 8. charge.refunded permanently revokes access
    const refundPayload = JSON.stringify({
      id: "evt_ref_001",
      livemode: true,
      type: "charge.refunded",
      data: { object: { payment_intent: "pi_live_bf_001", amount_refunded: 4900 } },
    });
    await worker.fetch(
      new Request("https://signals.estcheck.com/api/stripe-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(refundPayload, env.STRIPE_WEBHOOK_SECRET),
        },
        body: refundPayload,
      }),
      env,
    );
    const afterRefund = await worker.fetch(
      new Request(`https://signals.estcheck.com/fulfill/download?token=${rec.fulfillment_token}&format=json`),
      env,
    );
    assert.equal(afterRefund.status, 403);
  });

  it("enforces private no-store and CSV formula neutralization on subscription feed fulfillment", async () => {
    const { db, env } = createTestEnv();
    db.exec(`
      INSERT INTO realized_payments VALUES (
        'cs_live_sub_1','evt_sub_1','pi_sub_1','motus_daily_feed_79mo',7900,'usd','paid',
        'sub@example.com',NULL,'tok_sub_1',NULL,0,'2026-12-24T00:00:00Z'
      );
    `);
    const pageResp = await worker.fetch(new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_sub_1"), env);
    assert.equal(pageResp.status, 200);
    assert.equal(pageResp.headers.get("cache-control"), "private, no-store");
    assert.equal(pageResp.headers.get("referrer-policy"), "no-referrer");

    const dlResp = await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=tok_sub_1&stream=motus&format=csv"), env);
    assert.equal(dlResp.status, 200);
    assert.equal(dlResp.headers.get("cache-control"), "private, no-store");
    assert.equal(dlResp.headers.get("referrer-policy"), "no-referrer");
    assert.match(await dlResp.text(), /'=HYPERLINK/);
  });

  it("surfaces machine-readable $49 custom backfill scope contract across server-card, llms.txt, and MCP tools", async () => {
    const { env } = createTestEnv();

    const cardResp = await worker.fetch(new Request("https://signals.estcheck.com/.well-known/mcp/server-card.json"), env);
    assert.equal(cardResp.status, 200);
    const card = await cardResp.json();
    assert.equal(card.version, "2.4.4");
    assert.equal(card.commercialOffers.customBackfillScopeContract.price_usd, 49);
    assert.deepEqual(card.commercialOffers.customBackfillScopeContract.supported_streams, ["motus", "bmc35", "formd", "awards"]);

    const llmsResp = await worker.fetch(new Request("https://signals.estcheck.com/llms.txt"), env);
    const llmsText = await llmsResp.text();
    assert.match(llmsText, /Version: 2\.4\.4/);
    assert.match(llmsText, /stream=<motus\|bmc35\|formd\|awards>/);

    const initResp = await worker.fetch(
      new Request("https://signals.estcheck.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      }),
      env,
    );
    const initJson = await initResp.json();
    assert.equal(initJson.result.serverInfo.version, "2.4.4");
    assert.match(initJson.result.instructions, /5,000 rows \(\$49\)/);

    for (const [toolName, expectedStream] of [
      ["query_motus_events", "motus"],
      ["query_pending_cancellations", "bmc35"],
      ["query_form_d_filings", "formd"],
      ["query_federal_awards", "awards"],
    ]) {
      const r = await worker.fetch(
        new Request("https://signals.estcheck.com/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: { limit: 5 } } }),
        }),
        env,
      );
      const data = await r.json();
      const payload = JSON.parse(data.result.content[0].text);
      assert.equal(payload.max_free_rows, 100);
      assert.equal(payload.commercial_export.sku, "custom_backfill_extract_49");
      assert.equal(payload.commercial_export.price_usd, 49);
      assert.match(payload.commercial_export.scope_example, new RegExp(`stream=${expectedStream}`));
    }
  });
});

describe("Purchased recurring feed scope and truthful delivery", () => {
  function paidFeed(db, sku, token) {
    db.prepare("INSERT INTO realized_payments VALUES (?,?,?,?,?,?,?,?,?,?,NULL,0,?)")
      .run("cs_live_"+token,"evt_"+token,"pi_"+token,sku,sku==="motus_daily_feed_79mo"?7900:9900,
        "usd","paid",null,null,token,"2026-12-24T00:00:00Z");
  }
  function delivery(db,token) {
    return db.prepare("SELECT fulfilled_at FROM realized_payments WHERE fulfillment_token=?").get(token).fulfilled_at;
  }
  it("MOTUS page and download refuse non-purchased capital and awards feeds", async () => {
    const {db,env}=createTestEnv();
    paidFeed(db,"motus_daily_feed_79mo","scope_motus");
    const page=await worker.fetch(new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_scope_motus"),env);
    const html=await page.text();
    assert.match(html,/stream=motus/);
    assert.match(html,/stream=bmc35/);
    assert.doesNotMatch(html,/stream=formd|stream=awards/);
    for(const stream of ["formd","awards","unknown"]) {
      const r=await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=scope_motus&format=json&stream="+stream),env);
      assert.notEqual(r.status,200);
      assert.equal(delivery(db,"scope_motus"),null);
    }
    const response=await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=scope_motus&format=json&stream=bmc35"),env);
    assert.equal(response.status,200);
    assert.equal((await response.json()).stream,"bmc35");
    assert.ok(delivery(db,"scope_motus"));
  });
  it("Form D default resolves to actual purchased SEC feed, not MOTUS", async () => {
    const {db,env}=createTestEnv();
    paidFeed(db,"formd_daily_feed_99mo","scope_formd");
    const page=await worker.fetch(new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_scope_formd"),env);
    const html=await page.text();
    assert.match(html,/stream=formd/);
    assert.doesNotMatch(html,/stream=motus|stream=bmc35|stream=awards/);
    const denied=await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=scope_formd&stream=motus&format=json"),env);
    assert.equal(denied.status,403);
    assert.equal(delivery(db,"scope_formd"),null);
    const resp=await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=scope_formd&format=json"),env);
    assert.equal(resp.status,200);
    const body=await resp.json();
    assert.equal(body.stream,"formd");
    assert.equal(body.rows[0].cik,"1234567");
    assert.ok(delivery(db,"scope_formd"));
  });
  it("invalid format, empty archive and failed query never mark paid subscription fulfilled", async () => {
    const {db,env}=createTestEnv();
    paidFeed(db,"formd_daily_feed_99mo","scope_empty");
    const url="https://signals.estcheck.com/fulfill/download?token=scope_empty&stream=formd";
    let r=await worker.fetch(new Request(url+"&format=pdf"),env);
    assert.equal(r.status,400);
    assert.equal(delivery(db,"scope_empty"),null);
    db.exec("DELETE FROM form_d_filings");
    r=await worker.fetch(new Request(url+"&format=json"),env);
    assert.equal(r.status,503);
    assert.equal(delivery(db,"scope_empty"),null);
    db.exec("DROP TABLE form_d_filings");
    r=await worker.fetch(new Request(url+"&format=csv"),env);
    assert.equal(r.status,503);
    assert.equal(r.headers.get("cache-control"),"private, no-store");
    assert.equal(delivery(db,"scope_empty"),null);
  });
  for(const state of ["canceled","expired","unpaid","wrong_link","wrong_price","wrong_period","other_invoice","refunded","disputed","unavailable"]) {
    it("blocks existing paid token after "+state+" without recording delivery",async()=>{
      const {db,env}=createTestEnv();
      paidFeed(db,"formd_daily_feed_99mo","scope_formd");
      stripeState=state;
      const page=await worker.fetch(new Request("https://signals.estcheck.com/fulfill?session_id=cs_live_scope_formd"),env);
      assert.equal(page.status,state==="unavailable"?503:403);
      const response=await worker.fetch(new Request("https://signals.estcheck.com/fulfill/download?token=scope_formd&format=json"),env);
      assert.equal(response.status,state==="unavailable"?503:403);
      assert.equal(response.headers.get("cache-control"),"private, no-store");
      assert.equal(delivery(db,"scope_formd"),null);
    });
  }
  it("missing verifier fails closed, valid cancellation at period end remains accessible",async()=>{
    const {db,env}=createTestEnv();
    paidFeed(db,"formd_daily_feed_99mo","scope_formd");
    const url="https://signals.estcheck.com/fulfill/download?token=scope_formd&format=json";
    const key=env.STRIPE_FEED_READ_KEY;delete env.STRIPE_FEED_READ_KEY;
    assert.equal((await worker.fetch(new Request(url),env)).status,503);
    assert.equal(stripeCalls,0);assert.equal(delivery(db,"scope_formd"),null);
    env.STRIPE_FEED_READ_KEY=key; stripeState="cancel_at_end";
    assert.equal((await worker.fetch(new Request(url),env)).status,200);
    assert.equal(stripeCalls,4);assert.ok(delivery(db,"scope_formd"));
    stripeState="canceled";
    assert.equal((await worker.fetch(new Request(url),env)).status,403);
    assert.equal(stripeCalls,6);
  });
  it("duplicate successful downloads do not add delivery events", async () => {
    const {db,env}=createTestEnv();
    paidFeed(db,"formd_daily_feed_99mo","scope_repeat");
    const url="https://signals.estcheck.com/fulfill/download?token=scope_repeat&stream=formd&format=json";
    const first=await worker.fetch(new Request(url),env);
    assert.equal(first.status,200);
    const stamp=delivery(db,"scope_repeat");
    assert.ok(stamp);
    const second=await worker.fetch(new Request(url),env);
    assert.equal(second.status,200);
    assert.equal(delivery(db,"scope_repeat"),stamp);
    assert.equal(db.prepare("SELECT count(*) AS c FROM commercial_funnel_events WHERE stage='REPORT_DELIVERED'").get().c,1);
  });
});

describe("public coverage disclosure before checkout", () => {
  it("renders current partial and unknown coverage without promising exhaustive records", async () => {
    const {db, env} = createTestEnv();
    db.exec("INSERT INTO ingestion_cursors (stream,status,coverage_pct,ingested_total,upstream_total) VALUES ('sec_form_d','draining',71.8,772,1075),('fmcsa_motus_events','complete',100,4247,349),('fmcsa_bmc35_pending','draining',80.2,1929,2405)");
    const r=await worker.fetch(new Request("https://signals.estcheck.com/"),env);
    assert.equal(r.status,200);
    const html=await r.text();
    assert.doesNotMatch(html,/Captured Complete|COMPLETE LONGITUDINAL|paginated to completeness|Live complete|Complete post-L/i);
    assert.match(html,/SEC Form D: acquisition incomplete/);
    assert.match(html,/BMC-35: acquisition incomplete/);
    assert.match(html,/MOTUS: tracked window reported complete/);
    assert.match(html,/Federal awards: status unknown/);
    assert.match(html,/includes amendments; not capital raised/);
    assert.ok(html.indexOf("Current archive coverage") < html.indexOf("Buy Now — $15"));
    assert.match(html,/href='\/api\/control-plane'/);
  });
  it("directs assistants to status before paid scope rather than promising complete capture", async () => {
    const {env}=createTestEnv();
    const r=await worker.fetch(new Request("https://signals.estcheck.com/llms.txt"),env);
    assert.match(await r.text(),/Coverage: check get_archive_status before buying; archive records may be incomplete/);
    const res=await worker.fetch(new Request("https://signals.estcheck.com/mcp",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})}),env);
    const tools=(await res.json()).result.tools;
    for(const name of ["query_motus_events","query_form_d_filings"]){
      const desc=tools.find(x=>x.name===name).description;
      assert.doesNotMatch(desc,/\bcomplete\b/);
      assert.match(desc,/get_archive_status/);
    }
  });
});

describe("direct buyer entry coverage", () => {
  it("discloses relevant stream status before any paid CTA on every direct feed page", async () => {
    const {db,env}=createTestEnv();
    db.exec("INSERT INTO ingestion_cursors (stream,status) VALUES ('sec_form_d','draining'),('fmcsa_motus_events','complete'),('fmcsa_bmc35_pending','draining')");
    for (const [path,labels,excluded] of [
      ["/form-d", ["SEC Form D: acquisition incomplete"], ["BMC-35:","Federal awards:"]],
      ["/motus", ["MOTUS: tracked window reported complete","BMC-35: acquisition incomplete"], ["SEC Form D:"]],
      ["/awards", ["Federal awards: status unknown"], ["SEC Form D:","BMC-35:"]],
      ["/participation", ["SEC Form D: acquisition incomplete","Federal awards: status unknown"], []],
    ]) {
      const r=await worker.fetch(new Request("https://signals.estcheck.com"+path),env);
      assert.equal(r.status,200);
      const html=await r.text(), first=html.indexOf("https://buy.stripe.com/");
      assert.ok(first>0);
      const before=html.slice(0,first);
      assert.match(before,/Current archive coverage/);
      for (const label of labels) assert.ok(before.includes(label),path+" "+label);
      for (const label of excluded) assert.ok(!before.includes(label),path+" "+label);
      assert.match(before,/not unavailable upstream data/);
      if(path==="/form-d"){
        assert.match(html,/<th>Reported offering<\/th><th>Reported sold<\/th>/);
        assert.match(html,/amendments may repeat earlier amounts; do not add them as new capital raised/);
        assert.match(html,/Subscribe Daily Feed — \$99\/mo/);
      }
    }
  });
  it("still discloses unknown coverage if the status index cannot be queried", async () => {
    const {db,env}=createTestEnv();
    db.exec("DROP TABLE ingestion_cursors");
    const r=await worker.fetch(new Request("https://signals.estcheck.com/form-d"),env);
    assert.equal(r.status,200);
    const html=await r.text();
    assert.match(html,/SEC Form D: status unknown/);
    assert.ok(html.indexOf("Current archive coverage")<html.indexOf("https://buy.stripe.com/"));
  });
  it("separates a successful live USDOT lookup from the paid archived dossier", async () => {
    const {db,env}=createTestEnv();
    const savedFetch=globalThis.fetch;
    globalThis.fetch=async raw => {
      const u=new URL(raw);
      assert.equal(u.hostname,"data.transportation.gov");
      const dot=u.searchParams.get("$where").match(/'(\d+)'/)[1];
      return new Response(JSON.stringify(u.pathname.includes("az4n-8mr2")?[{legal_name:"Synthetic Carrier",dot_number:dot}]:[]),{status:200});
    };
    try {
      for(const [dot,hasMatch] of [["001001",true],["9999",false]]) {
        const r=await worker.fetch(new Request("https://signals.estcheck.com/dot/"+dot),env);
        assert.equal(r.status,200);
        const html=await r.text();
        assert.match(html,/Synthetic Carrier/);
        assert.ok(html.indexOf("Current archive coverage")<html.indexOf("https://buy.stripe.com/"));
        if(hasMatch){
          assert.match(html,/Archived match: <strong>USDOT 1001<\/strong>/);
          assert.match(html,/Buy Instant Dossier/);
        }else{
          assert.match(html,/No matching archived records for this USDOT/);
          assert.doesNotMatch(html,/Buy Instant Dossier/);
          assert.doesNotMatch(html,/14A00k2f4g9w47e1Aaak00c/);
        }
      }
      db.exec("DROP TABLE motus_pending_cancellations");
      const r=await worker.fetch(new Request("https://signals.estcheck.com/dot/1001"),env);
      const html=await r.text();
      assert.match(html,/Archive match could not be verified/);
      assert.doesNotMatch(html,/Buy Instant Dossier/);
    } finally { globalThis.fetch=savedFetch; }
  });
});
