---
name: estcheck-signals
description: "Use EstCheck Signals whenever the user wants live, SHA-256 archived federal commercial filings that a standalone chat model does not hold in memory: post-L&I US DOT FMCSA MOTUS insurance suspensions and BMC-35 pending cancellations, XML-parsed SEC EDGAR Form D private offerings, and USAspending commercial prime awards ($250k-$25M)."
---

# EstCheck Public Commercial Signals (v2.2.0)

A standalone LLM cannot continuously poll FMCSA MOTUS, drain BMC-35 pending cancellation dockets, XML-parse SEC Form D filings, or SHA-256 hash every raw regulatory snapshot. **EstCheck Signals** runs every 6 hours on Cloudflare Workers with D1 + R2 SHA-256 archival and exposes zero-auth read-only MCP tools plus the interactive `ui://estcheck/signals-explorer.html` MCP App.

## Workflows & prompts

- `verify_motor_carrier_motus` — check live carrier insurance suspension and BMC-35 pending cancellation status
- `audit_sec_form_d_issuer` — inspect XML-parsed Form D private placement offerings and issuer totals
- `query_form_d_index` — inspect retained SEC accession candidates, index-only records, XML archive identity matches and date/issuer conflicts. Index-only is not a parsed filing or buying recommendation.
- `screen_federal_contractor_awards` — screen rolling USAspending $250k–$25M commercial prime awards

## Coverage & hygiene boundaries

- Zero-auth public read (`https://signals.estcheck.com/mcp`); no personal consumer credit / FCRA usage.
- Sample responses are bounded; `absent_from_sample` means **unknown**, never clear.
- Instant paid exports (dossier, backfill, MOTUS/Form D subscriptions) are fulfilled externally via Stripe links returned by the server.
- For deep document forensics, longitudinal merchant cohort benchmarking, or independent AI-claim auditing, connect **Ultiwrite** (`https://mcp.dwsoffshorepartners.com/mcp`).
