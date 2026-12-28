# Verification record — AEGIS defensive assessment

Date: 2026-12-28  
Branch: `cursor/aegis-defensive-security-b60a`  
Mode: isolated synthetic tests + passive public GETs. No production writes.

## Commands

```sh
node worker/dossier/test.mjs
node worker/dossier/search.test.mjs
node --test worker/dossier/backfillScope.test.mjs \
  worker/dossier/commercialFulfillment.test.mjs \
  worker/dossier/formd.test.mjs \
  worker/dossier/socrataRetry.test.mjs \
  worker/dossier/telemetryConversion.test.mjs \
  worker/dossier/aegisDefensive.test.mjs \
  cli/watch.test.mjs
node scripts/run-aegis-regression.mjs
```

Typecheck: **not applicable** (plain JavaScript, no `tsconfig`).  
Lint: **not applicable** (no ESLint/config in repo). Syntax checked with `node --check` on Worker, CLI, and actor entry files.

## Baseline before new tests (repo `main` / branch start)

- `worker/dossier/test.mjs`: passed (`coverage and fulfillment tests passed`)
- `worker/dossier/search.test.mjs`: passed
- node:test suites: **47 passed, 0 failed**

## New defensive suite

`worker/dossier/aegisDefensive.test.mjs`: **17 passed, 0 failed** after fixture assertion correction (authorized fulfillment HTML may contain the buyer’s own token).

Full isolated runner `node scripts/run-aegis-regression.mjs`: existing suites plus the new defensive suite completed with **0 failures**, then `node --check` on Worker, CLI, and actor entry files.

Covered:
- Harvest bearer rejection
- Webhook missing secret, stale timestamp, tamper, non-live ignore
- Two-buyer token isolation
- Refund/dispute/unpaid denial
- HTML escaping
- Public responses omit synthetic emails/secrets
- MCP read-only tools and unknown-tool denial
- Parameterized MCP filters
- Telemetry minimization
- Search 120/min limit, per-IP isolation, fail-open
- Continuation allowlist
- Sample CSV column hygiene
- Invalid USDOT 400

## Live public observations (not a penetration test)

Performed with unauthenticated GET/HEAD only:

- HTTPS `/` 200, Cloudflare, `nosniff`, Referrer-Policy; no HSTS/CSP/frame headers
- HTTP `/` 200 without redirect to HTTPS
- `/api/status` version `2.3.2` (repo is `2.4.1`)
- Search GET returned `x-ratelimit-limit: 120`
- Empty `/fulfill` `cache-control: private, no-store`
- GET `/api/harvest` 404 (POST-only route)

Not performed: harvest POST, backfill-v2 POST, webhook POST, production D1/R2 access, credential use, load tests.

## Customer functionality preservation

Existing suites were preserved and re-run. No Worker runtime, pricing, checkout, MCP tool, or sample-format changes.

## Logging redaction

No Worker logging change. Source has no request `console` logging. Tests now assert public/telemetry paths omit synthetic buyer emails and secrets.

## Rollback

Revert the draft PR branch. Runtime production behavior is unchanged by this documentation-and-test change set. `.gitignore` only affects untracked local secret files.

## Remaining independent assessment

- Confirm deployed Worker revision vs `main`
- Owner review of YELLOW items
- Cloudflare TLS/HSTS/WAF configuration review
- D1/R2 backup restore drill in a non-production account
- Actor dependency lockfile + vulnerability scan
- GitHub code-scanning/Dependabot alert review by a principal with alert-read permission
- Independent penetration test if required by a customer; this assessment is not one
