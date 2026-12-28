#!/usr/bin/env node
/**
 * Isolated AEGIS regression runner for ultiwrite/public-signal-feeds.
 * Uses in-memory SQLite fixtures only. Does not load production secrets,
 * does not call live harvest/webhook/backfill endpoints, and incurs $0 spend.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(
  readFileSync(join(root, "worker/dossier/aegis-isolated-test-config.json"), "utf8"),
);

if (config.runtime?.production_bindings !== false) {
  console.error("Refusing to run: isolated test config must disable production bindings.");
  process.exit(1);
}

// These two files use top-level asserts rather than node:test.
const scriptSuites = [
  "worker/dossier/test.mjs",
  "worker/dossier/search.test.mjs",
];
const nodeTestSuites = config.suites.filter((p) => !scriptSuites.includes(p));

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      AEGIS_ISOLATED: "1",
      // Ensure accidental live credentials are not consumed by this runner.
      STRIPE_WEBHOOK_SECRET: "",
      HARVEST_SECRET: "",
      CLOUDFLARE_API_TOKEN: "",
    },
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

for (const suite of scriptSuites) {
  run(process.execPath, [suite]);
}
run(process.execPath, ["--test", ...nodeTestSuites]);

const syntaxTargets = [
  "worker/src/index.js",
  "worker/src/search.js",
  "worker/src/formd.js",
  "worker/src/backfillScope.js",
  "worker/src/telemetryConversion.js",
  "cli/dws-signals.mjs",
  "actors/fmcsa-motus-events/src/main.js",
  "actors/sec-form-d-daily/src/main.js",
];
for (const file of syntaxTargets) {
  run(process.execPath, ["--check", file]);
}

console.log("AEGIS isolated regression runner completed with syntax checks.");
