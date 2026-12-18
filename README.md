# DWS Public Signals — FMCSA MOTUS (Post-L&I) & SEC EDGAR Form D Longitudinal Feeds

Live hosted service & MCP server: **https://dws-public-signals.ultiwrite.workers.dev/**

Two high-intent public-record commercial intelligence streams archived every 6 hours with SHA-256 content-addressed provenance receipts:

1. **FMCSA MOTUS Post-L&I Carrier Insurance Suspensions & New Authorities**
   - Built for commercial trucking insurance producers, MGAs, freight factoring desks, and freight brokers after FMCSA retired legacy `li-public.fmcsa.dot.gov` on May 14, 2026.
   - Joins official US DOT Socrata MOTUS datasets (`e67p-xyd5` RevokeSuspend, `dm5j-zc6c` AuthHist, `az4n-8mr2` Company Census, `inys-ebih` Motus Carrier, `3uet-3z4i` Motus InsHist).
   - Delivers 30-day involuntary insurance-cancellation notices, newly granted MC/USDOT authorities, fleet size (`power_units`), driver count, hazmat flag, carrier age, required BIPD coverage, and incumbent insurer.
   - Strict TCPA/DNC hygiene: bulk CSV/JSON exports omit personal phone numbers and email addresses. Not for FCRA-regulated personal eligibility decisions.

2. **SEC EDGAR Form D Daily Private Capital Offerings (XML-Parsed)**
   - Built for commercial D&O/E&O insurance brokers, venture banks, fund administrators, CPAs, and deal origination teams.
   - Parses official SEC EDGAR `primary_doc.xml` directly for legal entity name, state, city, industry group, total offering USD, total amount sold, minimum investment, first sale date, lead executive officer/GP, and broker-dealer compensation flag.

## Live Endpoints (No Key Required for Samples & Lookups)

- Web Explorer & Commercial Offers: https://dws-public-signals.ultiwrite.workers.dev/
- Live Post-L&I USDOT Lookup: `https://dws-public-signals.ultiwrite.workers.dev/dot/2792286` (or `/api/dot/2792286`)
- Live FMCSA MOTUS CSV / JSON Sample: `/api/motus/sample.csv` · `/api/motus/sample.json`
- Live SEC Form D CSV / JSON Sample: `/api/form-d/sample.csv` · `/api/form-d/sample.json`
- MCP JSON-RPC 2.0 Server: `POST https://dws-public-signals.ultiwrite.workers.dev/mcp`
- RSS Tapes: `/feed/motus.xml` · `/feed/form-d.xml`
- Archive Status & SHA-256 Receipts: `/api/status`

## Repository Contents

- `actors/fmcsa-motus-events/` — Ready-to-publish Apify Store Pay-Per-Event Actor (`$0.02/record`, event key `motus-event-record`)
- `actors/sec-form-d-daily/` — Ready-to-publish Apify Store Pay-Per-Event Actor (`$0.02/filing`, event key `form-d-filing-parsed`)
- `cli/dws-signals.mjs` — Zero-dependency Node 22 CLI
- `mcp.json` — Plug-and-play MCP server config for Claude Desktop, Cursor, and MCP clients
- `worker/src/index.js` — Cloudflare Worker source (D1 + R2 + 6h Cron)

## Quick Start (Zero Dependencies, Node 22+)

```bash
node cli/dws-signals.mjs dot 2792286
node cli/dws-signals.mjs motus --state TX --type suspension_notice
node cli/dws-signals.mjs form-d --industry Technology
node cli/dws-signals.mjs status
```

## Deploying Actors to Apify Store (GitHub-Linked)

In Apify Console -> **Actors -> Create new -> Link Git repository**:
1. Repository URL: this repository URL
2. Subdirectory: `actors/fmcsa-motus-events` (or `actors/sec-form-d-daily`)
3. Monetization -> **Pay per event** -> configure `motus-event-record` (`$0.02`) / `form-d-filing-parsed` (`$0.02`).

## Commercial Feeds

- **FMCSA MOTUS Daily Event Feed**: $79/month (all 50 states, CSV + JSON)
- **SEC Form D Daily Private Capital Feed**: $99/month (CSV + JSON)
- **Custom Filtered Backfill Extract**: $49 one-time (delivered within 1 business day with SHA-256 provenance)
- Order via https://dws-public-signals.ultiwrite.workers.dev/#order
