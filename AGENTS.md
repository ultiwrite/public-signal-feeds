# Agent notes — ultiwrite/public-signal-feeds

Read this file and [`SECURITY.md`](SECURITY.md) before changing code.

## Product

Cloudflare Worker (`worker/src/index.js`) plus CLI, MCP metadata, and two Apify actors. Public federal-record feeds with optional paid Stripe fulfillment.

## Constraints

- Preserve existing customer checkout, fulfillment, sample, search, and MCP behavior.
- Do not deploy, merge, rotate credentials, or change production Cloudflare/D1/R2/Stripe configuration from an agent session unless the owner explicitly requests it.
- Security work in this repo is defense-only: tests, documentation, evidence, and isolated fixtures. Header enforcement, rate-limit policy, auth changes, and dependency upgrades need senior review.
- Use synthetic data (`@example.test`, `cs_aegis_*`, in-memory SQLite). Never copy production buyer emails, session IDs, or tokens into tests or docs.
- Run `node scripts/run-aegis-regression.mjs` after defensive changes.

## Layout

- `worker/src/` — Worker, search, Form D ingest, scoped backfill, telemetry
- `worker/dossier/` — isolated regression suites
- `cli/` — local public-feed client
- `actors/` — Apify pay-per-event extractors
