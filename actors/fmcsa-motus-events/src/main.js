import crypto from "node:crypto";

const DOT_UA = "DWS-Public-Signals-Apify/1.0";

function ymdCompact(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400_000);
  return (
    d.getUTCFullYear() +
    String(d.getUTCMonth() + 1).padStart(2, "0") +
    String(d.getUTCDate()).padStart(2, "0")
  );
}

function fmtDate(s) {
  const c = String(s || "").replace(/[^0-9]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}` : String(s || "");
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function socrata(datasetId, params) {
  const url = `https://data.transportation.gov/resource/${datasetId}.json?${new URLSearchParams(params).toString()}`;
  const res = await fetch(url, { headers: { "user-agent": DOT_UA, accept: "application/json" } });
  if (!res.ok) throw new Error(`Socrata ${datasetId} HTTP ${res.status}`);
  return res.json();
}

export async function runMotusExtract(input = {}) {
  const eventTypes = Array.isArray(input.eventTypes) && input.eventTypes.length
    ? input.eventTypes
    : ["suspension_notice", "new_authority"];
  const lookbackDays = Math.min(Math.max(Number(input.lookbackDays) || 3, 1), 30);
  const states = new Set((input.states || []).map((s) => String(s).trim().toUpperCase()).filter(Boolean));
  const minPowerUnits = Math.max(Number(input.minPowerUnits) || 0, 0);
  const maxResults = Math.min(Math.max(Number(input.maxResults) || 200, 1), 5000);
  const since = ymdCompact(lookbackDays);

  const rawEvents = [];
  if (eventTypes.includes("suspension_notice")) {
    const revs = await socrata("e67p-xyd5", {
      $where: `order1_serve_date >= '${since}'`,
      $order: "order1_serve_date DESC",
      $limit: String(Math.min(maxResults * 2, 1000)),
    });
    for (const r of revs) {
      if (!r.usdot_number) continue;
      rawEvents.push({
        event_type: "suspension_notice",
        usdot_number: String(r.usdot_number).trim(),
        docket_number: r.docket_number || null,
        op_auth_type: r.op_auth_type || null,
        event_date: fmtDate(r.order1_serve_date),
        effective_date: fmtDate(r.order1_effective_date),
        event_desc: r.order1_type_desc || "Operating Authority Involuntary Suspension Notice",
      });
    }
  }

  if (eventTypes.includes("new_authority")) {
    const auths = await socrata("dm5j-zc6c", {
      $where: `status_change_date >= '${since}' AND op_auth_status = 'Active'`,
      $order: "status_change_date DESC",
      $limit: String(Math.min(maxResults * 2, 1000)),
    });
    for (const a of auths) {
      if (!a.usdot_number) continue;
      rawEvents.push({
        event_type: "new_authority",
        usdot_number: String(a.usdot_number).trim(),
        docket_number: a.docket_number || null,
        op_auth_type: a.op_auth_type || null,
        event_date: fmtDate(a.status_change_date),
        effective_date: fmtDate(a.status_change_date),
        event_desc: a.reason || "Operating Authority Granted Active",
      });
    }
  }

  const uniqueDots = [...new Set(rawEvents.map((e) => e.usdot_number).filter((d) => /^\d+$/.test(d)))];
  const cenMap = new Map();
  const carMap = new Map();
  const insMap = new Map();

  for (const batch of chunk(uniqueDots, 60)) {
    const inList = batch.map((d) => `'${d}'`).join(",");
    const [cen, car, ins] = await Promise.all([
      socrata("az4n-8mr2", {
        $select: "dot_number,legal_name,phy_city,phy_state,phy_zip,power_units,total_drivers,add_date,hm_ind",
        $where: `dot_number in (${inList})`,
        $limit: "120",
      }).catch(() => []),
      socrata("inys-ebih", {
        $select: "usdot_number,docket_number,legal_name,bus_city,bus_state_code,bus_zip_code,min_cov_amount,bipd_file,bus_undeliverable_mail",
        $where: `usdot_number in (${inList})`,
        $limit: "150",
      }).catch(() => []),
      socrata("3uet-3z4i", {
        $select: "usdot_number,insurance_company_name,cancl_effective_date,max_cov_amount",
        $where: `usdot_number in (${inList})`,
        $order: "cancl_effective_date DESC",
        $limit: "200",
      }).catch(() => []),
    ]);
    for (const c of cen) if (c.dot_number) cenMap.set(String(c.dot_number).trim(), c);
    for (const m of car) if (m.usdot_number && (!carMap.has(String(m.usdot_number).trim()) || m.legal_name)) carMap.set(String(m.usdot_number).trim(), m);
    for (const i of ins) {
      const u = String(i.usdot_number || "").trim();
      if (u && i.insurance_company_name && !insMap.has(u)) insMap.set(u, i);
    }
  }

  const nowUtc = new Date().toISOString();
  const out = [];
  for (const e of rawEvents) {
    const c = cenMap.get(e.usdot_number) || {};
    const m = carMap.get(e.usdot_number) || {};
    const i = insMap.get(e.usdot_number) || {};
    const state = (c.phy_state || m.bus_state_code || "").toUpperCase() || null;
    const powerUnits = c.power_units != null && Number.isFinite(Number(c.power_units)) ? Number(c.power_units) : null;
    if (states.size > 0 && (!state || !states.has(state))) continue;
    if (minPowerUnits > 0 && (powerUnits === null || powerUnits < minPowerUnits)) continue;

    const rec = {
      event_type: e.event_type,
      usdot_number: e.usdot_number,
      docket_number: e.docket_number || m.docket_number || null,
      legal_name: c.legal_name || m.legal_name || null,
      op_auth_type: e.op_auth_type,
      event_date: e.event_date,
      effective_date: e.effective_date,
      event_desc: e.event_desc,
      phy_city: c.phy_city || m.bus_city || null,
      phy_state: state,
      phy_zip: c.phy_zip || m.bus_zip_code || null,
      power_units: powerUnits,
      total_drivers: c.total_drivers != null && Number.isFinite(Number(c.total_drivers)) ? Number(c.total_drivers) : null,
      add_date: c.add_date ? fmtDate(c.add_date) : null,
      hm_ind: c.hm_ind || null,
      min_cov_amount: m.min_cov_amount != null && Number.isFinite(Number(m.min_cov_amount)) ? Number(m.min_cov_amount) : null,
      bipd_file: m.bipd_file != null && Number.isFinite(Number(m.bipd_file)) ? Number(m.bipd_file) : null,
      incumbent_insurer: i.insurance_company_name || null,
      cancl_effective_date: i.cancl_effective_date ? fmtDate(i.cancl_effective_date) : null,
      undeliverable_mail: m.bus_undeliverable_mail || null,
      observed_utc: nowUtc,
      lookup_url: `https://dws-public-signals.ultiwrite.workers.dev/dot/${e.usdot_number}`,
    };
    rec.record_sha256 = crypto.createHash("sha256").update(JSON.stringify(rec)).digest("hex");
    out.push(rec);
    if (out.length >= maxResults) break;
  }
  return out;
}

async function main() {
  if (process.env.LOCAL_TEST === "1") {
    const rows = await runMotusExtract({ lookbackDays: 3, maxResults: 10 });
    console.log(JSON.stringify({ ok: true, count: rows.length, sample: rows.slice(0, 3) }, null, 2));
    return;
  }
  const { Actor } = await import("apify");
  await Actor.init();
  const input = (await Actor.getInput()) || {};
  const rows = await runMotusExtract(input);
  for (const row of rows) {
    // Pay-Per-Event billing hook ('motus-event-record' configured at $0.02/record in Apify Console)
    await Actor.pushData(row, "motus-event-record");
  }
  await Actor.exit();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
