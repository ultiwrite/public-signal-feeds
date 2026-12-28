# Internal software bill of materials — public-signal-feeds

Generated from repository manifests and source on 2026-12-28. No third-party SBOM SaaS was purchased. Actor lockfiles are absent, so transitive Apify packages are **not** fully resolved here.

## First-party components

| Component | Path | Runtime | Notes |
| --- | --- | --- | --- |
| Cloudflare Worker | `worker/src/*.js` | Workers (`compatibility_date = 2026-12-01`) | No npm dependencies |
| Search module | `worker/src/search.js` | Workers | D1 rate-limit table |
| Form D ingest/parser | `worker/src/formd.js` | Workers | SEC EFTS + XML tag parse |
| Scoped backfill | `worker/src/backfillScope.js` | Workers | Paid export |
| Telemetry/funnel | `worker/src/telemetryConversion.js` | Workers | No PII in continuation IDs |
| CLI | `cli/dws-signals.mjs` | Node 20+ | Zero npm deps; optional live HTTPS to public API |
| Watch tests | `cli/watch.test.mjs` | Node test | Local HTTP fixture |
| Isolated tests | `worker/dossier/*.mjs` | Node 22 + `node:sqlite` | In-memory only |

## Bindings and external services

| Name | Where declared | Purpose |
| --- | --- | --- |
| D1 `dws-public-signals` | `worker/wrangler.toml` | Archive index, payments ledger, telemetry |
| R2 `dws-public-signals-archive` | `worker/wrangler.toml` | SHA-256 raw snapshots |
| Cron `15 */6 * * *` | `worker/wrangler.toml` | Harvest |
| `HARVEST_SECRET` | Worker env (not in git) | Harvest POST auth |
| `STRIPE_WEBHOOK_SECRET` | Worker env (not in git) | Webhook HMAC |
| Stripe Payment Links | `worker/src/index.js` `PAY` | Public checkout |
| FMCSA Socrata | `data.transportation.gov` | MOTUS/BMC-35 |
| SEC EDGAR / EFTS | `efts.sec.gov`, `www.sec.gov` | Form D |
| USAspending | `api.usaspending.gov` | Awards |
| IndexNow | public key route | Search-engine notification key |

## Apify actors

| Actor | Manifest | Direct dependency | Container |
| --- | --- | --- | --- |
| `actors/fmcsa-motus-events` | `package.json` version 1.0.0 | `apify@^3.2.0` | `FROM apify/actor-node:22`; `npm install --omit=dev --omit=optional` |
| `actors/sec-form-d-daily` | `package.json` version 1.0.0 | `apify@^3.2.0` | same |

No `package-lock.json` is committed. Reproducible actor builds are **not verified**.

## GitHub / supply-chain signals

- License: MIT (`LICENSE`)
- Secret scanning: enabled (repository metadata)
- Secret scanning push protection: enabled
- Dependabot security updates: disabled
- Workflows listed: dynamic CodeQL only
- Root CI test workflow: absent

## Lockfile / runtime versions

- Worker: no Node package lock; Cloudflare compatibility date `2026-12-01`
- CLI/tests: Node 20+ documented; assessment runner used Node v22.24.0
- Actors: Node 22 base image tag `apify/actor-node:22` (floating tag)

## Intentionally omitted

Production secret values, D1 row contents, and live buyer records.
