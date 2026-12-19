#!/usr/bin/env node
/**
 * DWS Public Signals CLI — Zero-dependency terminal client for https://signals.estcheck.com
 *
 * Usage:
 *   node cli/dws-signals.mjs dot 2792286
 *   node cli/dws-signals.mjs motus --state TX --type suspension_notice
 *   node cli/dws-signals.mjs bmc35
 *   node cli/dws-signals.mjs form-d --state CALIFORNIA --industry Technology
 *   node cli/dws-signals.mjs awards
 *   node cli/dws-signals.mjs status
 *   node cli/dws-signals.mjs control-plane
 */

const BASE = process.env.DWS_SIGNALS_BASE || "https://signals.estcheck.com";

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(`DWS Public Signals CLI (${BASE})\n\nCommands:\n  dot <usdot>                 Live post-L&I FMCSA MOTUS carrier insurance & suspension lookup\n  motus [--state TX] [--type suspension_notice|new_authority]\n  bmc35                       Upcoming FMCSA BMC-35 pending insurance cancellations\n  watch <ciks.txt> [sample.json]  Match local issuer IDs against Form D filings\n  form-d [--state CA] [--industry Technology]\n  awards                      Recent USAspending.gov $250k-$25M commercial prime contract awards\n  status                      Completeness metrics & SHA-256 harvest receipts\n  control-plane               Shared economic execution control plane JSON`);
    return;
  }

  if (cmd === "watch") {
    if (!rest[0] || rest.length > 2) throw Error("Usage: watch <ciks.txt> [sample.json]");
    const { readFile } = await import("node:fs/promises");
    function cik(value) {
      const raw = String(value).trim();
      if (!/^\d{1,10}$/.test(raw) || !Number(raw)) throw Error("Invalid CIK. Use 1–10 digits per issuer.");
      return String(Number(raw));
    }
    const ids = new Set((await readFile(rest[0], "utf8")).split(/[\s,]+/).filter(Boolean).map(cik));
    if (!ids.size) throw Error("Empty watchlist");
    let data;
    if (rest[1]) {
      data = JSON.parse(await readFile(rest[1], "utf8"));
    } else {
      const res = await fetch(BASE + "/api/form-d/sample.json", {signal: AbortSignal.timeout(15000)});
      if (!res.ok) throw Error("Form D sample HTTP " + res.status);
      data = await res.json();
    }
    const rows = Array.isArray(data) ? data : data?.rows;
    if (!Array.isArray(rows)) throw Error("Expected a Form D rows array");
    const matches = [], seen = new Map(), names = new Map(), found = new Set();
    for (const row of rows) {
      const id = cik(row.cik);
      const accession = String(row.accession_no).replaceAll("-", "");
      if (!/^\d{18}$/.test(accession) || !row.entity_name?.trim() || !["D","D/A"].includes(row.form_type))
        throw Error("Invalid Form D record");
      const name = row.entity_name.trim().toUpperCase().replace(/\s+/g, " ");
      if (!names.has(name)) names.set(name, new Set());
      names.get(name).add(id);
      if (!ids.has(id)) continue;
      const key = id + ":" + accession;
      if (seen.has(key)) {
        if (seen.get(key) !== name) throw Error("Conflicting names for one filing");
        continue;
      }
      seen.set(key, name);
      found.add(id);
      matches.push({cik: id, issuer: row.entity_name, accession, filed: row.file_date,
        form: row.form_type, amendment: row.form_type === "D/A",
        source: "https://www.sec.gov/Archives/edgar/data/" + id + "/" + accession + "/primary_doc.xml"});
    }
    const shared_names = [...names].filter(([, group]) => group.size > 1 && [...group].some(id => ids.has(id)))
      .map(([name, group]) => ({name, ciks: [...group]}));
    console.log(JSON.stringify({
      scope: "Only supplied rows. Missing issuers may have other filings. Amendments do not establish new proceeds.",
      generated_utc: data.generated_utc ?? null, rows_checked: rows.length, matches, shared_names,
      absent_from_sample: [...ids].filter(id => !found.has(id)),
      dossier: matches.length ? {price_usd: 15, instructions: "Enter one matching CIK at checkout.",
        url: "https://buy.stripe.com/14A00k2f4g9w47e1Aaak00c?client_reference_id=cli_form_d_watch"} : null
    }, null, 2));
    return;
  }

  let url;
  if (cmd === "dot" && rest[0]) {
    url = `${BASE}/api/dot/${encodeURIComponent(rest[0])}`;
  } else if (cmd === "motus") {
    const qs = new URLSearchParams();
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === "--state" && rest[i + 1]) qs.set("state", rest[i + 1]);
      if (rest[i] === "--type" && rest[i + 1]) qs.set("type", rest[i + 1]);
    }
    url = `${BASE}/api/motus/sample.json${qs.toString() ? `?${qs}` : ""}`;
  } else if (cmd === "bmc35") {
    url = `${BASE}/api/bmc35/sample.json`;
  } else if (cmd === "form-d") {
    const qs = new URLSearchParams();
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === "--state" && rest[i + 1]) qs.set("state", rest[i + 1]);
      if (rest[i] === "--industry" && rest[i + 1]) qs.set("industry", rest[i + 1]);
    }
    url = `${BASE}/api/form-d/sample.json${qs.toString() ? `?${qs}` : ""}`;
  } else if (cmd === "awards") {
    url = `${BASE}/api/awards/sample.json`;
  } else if (cmd === "status") {
    url = `${BASE}/api/status`;
  } else if (cmd === "control-plane") {
    url = `${BASE}/api/control-plane`;
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
  }

  const res = await fetch(url, { headers: { accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${text}`);
    process.exit(1);
  }
  console.log(text);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
