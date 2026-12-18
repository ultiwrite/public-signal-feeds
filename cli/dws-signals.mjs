#!/usr/bin/env node
/**
 * DWS Public Signals CLI — Zero-dependency terminal client for:
 *   1. Post-L&I US DOT FMCSA MOTUS insurance & 30-day suspension lookup
 *   2. Daily XML-parsed SEC EDGAR Form D private capital filings
 *
 * Usage:
 *   node cli/dws-signals.mjs dot 2792286
 *   node cli/dws-signals.mjs motus --state TX --type suspension_notice
 *   node cli/dws-signals.mjs form-d --state CALIFORNIA --industry Technology
 *   node cli/dws-signals.mjs status
 */

const BASE = process.env.DWS_SIGNALS_BASE || "https://dws-public-signals.ultiwrite.workers.dev";

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(`DWS Public Signals CLI (${BASE})\n\nCommands:\n  dot <usdot>                 Live post-L&I FMCSA MOTUS lookup\n  motus [--state TX] [--type suspension_notice|new_authority]\n  form-d [--state CA] [--industry Technology]\n  status                      Archive telemetry and SHA-256 harvest receipts`);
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
  } else if (cmd === "form-d") {
    const qs = new URLSearchParams();
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === "--state" && rest[i + 1]) qs.set("state", rest[i + 1]);
      if (rest[i] === "--industry" && rest[i + 1]) qs.set("industry", rest[i + 1]);
    }
    url = `${BASE}/api/form-d/sample.json${qs.toString() ? `?${qs}` : ""}`;
  } else if (cmd === "status") {
    url = `${BASE}/api/status`;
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
