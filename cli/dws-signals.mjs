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
    console.log(`DWS Public Signals CLI (${BASE})\n\nCommands:\n  dot <usdot>                 Live post-L&I FMCSA MOTUS carrier insurance & suspension lookup\n  motus [--state TX] [--type suspension_notice|new_authority]\n  bmc35                       Upcoming FMCSA BMC-35 pending insurance cancellations\n  form-d [--state CA] [--industry Technology]\n  awards                      Recent USAspending.gov $250k-$25M commercial prime contract awards\n  status                      Completeness metrics & SHA-256 harvest receipts\n  control-plane               Shared economic execution control plane JSON`);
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
