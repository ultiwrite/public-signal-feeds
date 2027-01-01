# DWS Public Signals (EstCheck) — FMCSA MOTUS, SEC Form D & Federal Awards

- **Live Web & Instant Checkout**: https://signals.estcheck.com/
- **Companion Commercial Conditions Storefront**: https://estcheck.com/
- **Live Remote MCP Server (No Auth Required for Read/Lookup)**: `https://signals.estcheck.com/mcp`

## Which Nationwide issuer belongs in your file?

Three examples of Ohio insurance filings on December 18, 2026 share the Nationwide name. A name search can put the wrong offering in a diligence file. Match the SEC identifier to your paperwork before ordering a report.

| Issuer and SEC filing | CIK | Amount sold as reported |
| --- | --- | ---: |
| [NATIONWIDE PRIVATE PLACEMENT VARIABLE ACCOUNT](https://www.sec.gov/Archives/edgar/data/1135856/000113585626000012/primary_doc.xml) | `1135856` | $10,095,493,733 |
| [Nationwide BOLI Private Placement Variable Account](https://www.sec.gov/Archives/edgar/data/1343394/000134339426000012/primary_doc.xml) | `1343394` | $6,077,199,862 |
| [NATIONWIDE PPVUL SEPARATE ACCOUNT 6](https://www.sec.gov/Archives/edgar/data/2047332/000204733226000012/primary_doc.xml) | `2047332` | $5,600,855,831 |

All three filings are **Form D/A amendments**. The amounts describe sales reported for each offering through that amendment. To measure changes, compare the same offering with its prior filing. Counting these totals as new money raised on December 18 would overstate the signal.

**[Order one issuer dossier for $15](https://buy.stripe.com/14A00k2f4g9w47e1Aaak00c?client_reference_id=github_form_da_20261218)** · Enter the matching CIK at checkout. For the BOLI account, use `1343394`. The report covers one issuer. If you only need the filing itself, the SEC links above are free.

## Check an issuer watchlist locally

Use Node 20+ and a text file of CIKs separated by commas or whitespace. Leading zeros are optional.

```sh
printf '%s\n' 1135856 1343394 2047332 > issuers.txt
node cli/dws-signals.mjs watch issuers.txt
node cli/dws-signals.mjs form-d --industry Insurance > insurance.json
node cli/dws-signals.mjs watch issuers.txt insurance.json
```

The first check requests the public sample without sending your CIKs. The second checks a saved extract offline. You can also supply a JSON array of Form D rows. Keep private lists outside version control.

The public sample is limited to 50 rows. On December 18, a 50-row snapshot missed all three examples above even though the database held all three. Treat `absent_from_sample` as unknown. For wider coverage, use a larger saved extract.

Each match links to SEC XML. The command counts each CIK and accession pair once, flags amendments and lists identical normalized names shared across CIKs. A match also includes an optional one-issuer dossier link. No purchase occurs when you run the command.

## Historical Form D extracts (operator-run)

For a scoped historical quarter, [the offline SEC quarterly extract workflow](cli/FORMD_QUARTERLY.md) joins the published submission, issuer, and offering tables by accession, with source digests, precise CIK/state filters and explicit amendment/coverage limitations. It does not replace the live primary-XML archive or change paid entitlement or fulfillment.

## Feed coverage

Continuous, paginated public-record commercial intelligence archived with SHA-256 content-addressed receipts on Cloudflare R2 + D1:

1. **FMCSA MOTUS Post-L&I Carrier Insurance Suspensions, Pending BMC-35 Cancellations & New Authorities**
   - Built after FMCSA retired legacy `li-public.fmcsa.dot.gov` on May 14, 2026.
   - Joins official US DOT Socrata MOTUS tables (`e67p-xyd5`, `dm5j-zc6c`, `3uet-3z4i`, `az4n-8mr2`, `inys-ebih`, `x96h-evps`) for 30-day involuntary suspension notices, pending BMC-35 cancellations, newly active MC/USDOT authorities, fleet size (`power_units`), hazmat flag, carrier age, required BIPD coverage, and incumbent insurer.
   - Strict TCPA/DNC hygiene (personal phones/emails omitted from bulk exports). Not a consumer reporting agency; not for FCRA-regulated personal eligibility decisions.
2. **SEC EDGAR Form D / D-A Daily Private Capital Offerings (XML-Parsed)**
   - Paginated archive extraction directly from SEC EDGAR `primary_doc.xml`: issuer legal name, state, city, industry group, total offering USD, amount sold, minimum investment, first sale date, lead executive officer/GP, and broker-dealer compensation flag.
3. **USAspending.gov Commercial Federal Prime Awards ($250k–$25M Band)**
   - Newly awarded SMB and mid-market federal prime contracts triggering immediate commercial spend on surety/performance bonds, insurance, DCAA compliance, staffing, and receivables financing.

## Live Instant Checkout (Stripe Live -> Immediate Self-Serve CSV/JSON Fulfillment)

- **Single-Entity Verified Federal Dossier ($15 one-time)**: https://buy.stripe.com/14A00k2f4g9w47e1Aaak00c
- **Custom Filtered Backfill Extract ($49 one-time)**: https://buy.stripe.com/eVqbJ2bPE0aygU03Iiak00d — select one stream (motus, bmc35, formd, or awards), up to 5,000 archived rows in CSV/JSON. Enter a date range and applicable filters at checkout, e.g. `stream=motus state=TX 2026-12-01..2026-12-24`. Check [current archive coverage](https://signals.estcheck.com/api/control-plane) first; unavailable records are not included.
- **FMCSA MOTUS Daily Event Feed ($79/month)**: https://buy.stripe.com/4gMcN69Hw1eC1Z67Yyak00e
- **SEC Form D Daily Private Capital Feed ($99/month)**: https://buy.stripe.com/4gM3cwg5U6yW5bidiSak00f

## Why Claude or ChatGPT Cannot Replace This Server

General-purpose AI models cannot independently maintain paginated post-L&I US DOT FMCSA MOTUS Socrata joins (after legacy `li-public.fmcsa.dot.gov` retired on May 14, 2026), track pre-suspension BMC-35 X-dates continuously, or retain timestamped SEC filing indexes and digests of validated Form D `primary_doc.xml` reads. Connect this server directly so your AI client queries authoritative, timestamped public records instead of guessing from web snippets.

## Remote MCP Tools, Interactive MCP Apps UI & Prompts (`POST https://signals.estcheck.com/mcp`, v2.2.0)

- **Tools**:
  - `lookup_usdot_motus(usdot)` — Live post-L&I insurance, suspension & authority lookup for any US motor carrier
  - `query_motus_events(event_type, state, min_power_units, limit)`
  - `query_pending_cancellations(state, min_power_units, limit)`
  - `query_form_d_filings(state, industry, min_offering_usd, limit)`
  - `query_federal_awards(state, min_usd, limit)`
  - `check_dossier_coverage(target)`
  - `get_archive_status()`
- **MCP Apps Interactive UI** (`resources/list`, `resources/read`, `text/html;profile=mcp-app`): `ui://estcheck/signals-explorer.html` — zero-dependency, empty-CSP inline table explorer with direct $15 Stripe dossier checkout and escalation link to [Ultiwrite Commercial Diligence](https://dwsoffshorepartners.com).
- **Prompts** (`prompts/list`, `prompts/get`): `verify_motor_carrier_motus`, `audit_sec_form_d_issuer`, `screen_federal_contractor_awards`.

Connect in Claude Code:
```bash
claude mcp add --transport http dws-public-signals https://signals.estcheck.com/mcp
```

## Free Live CSV / JSON Samples & CLI

- MOTUS CSV: https://signals.estcheck.com/api/motus/sample.csv
- Pending BMC-35 CSV: https://signals.estcheck.com/api/bmc35/sample.csv
- SEC Form D CSV: https://signals.estcheck.com/api/form-d/sample.csv
- Federal Awards CSV: https://signals.estcheck.com/api/awards/sample.csv

```bash
node cli/dws-signals.mjs dot 2792286
node cli/dws-signals.mjs bmc35
node cli/dws-signals.mjs form-d --industry Technology
node cli/dws-signals.mjs awards
node cli/dws-signals.mjs status
```

## Apify Store Pay-Per-Event Actors (Ready for GitHub-Linked Import)

- `actors/fmcsa-motus-events` (`motus-event-record` @ $0.02/record)
- `actors/sec-form-d-daily` (`form-d-filing-parsed` @ $0.02/filing)

Current BMC-35 source snapshot, archive membership coverage, and normalization limits are documented in [worker/BMC35_COVERAGE.md](worker/BMC35_COVERAGE.md).

### SEC Form D source coverage

The rolling acquisition window uses the SEC EDGAR daily master indexes for completed
weekdays when available, and date-partitioned EFTS observations where the daily
index is unavailable or not yet final. SEC full-text search counts documents and
can change while paging; they are not a unique-filing denominator. The archive's
current-window coverage uses exact accession/date/form/issuer membership of the
discovered index, and provisional days are explicitly partial. An observed-only
100% is not full-window coverage. Inspect `coverage_basis`,
`coverage_of_discovered_only`, and `full_window_coverage_established` in
`/api/status` or `/api/control-plane` before purchasing.

Daily dissemination indexes can carry earlier filing dates, including later
corrections. Those observations retain their actual filing dates and are not
counted as newly filed on the dissemination date. Conflicting previously
archived dates or issuer/form identities are retained as conflict evidence in the
content-addressed index receipt, not silently overwritten. XML retrieval must
return a live SEC Form D/D-A document with a primary issuer tied to the discovered
accession's CIK candidates; failed or invalid XML is not a normalized filing.
The existing bounded XML acquisition budget rotates among missing accessions
rather than getting stuck on permanently failing records. No additional paid
service or checkout changes.

Source documentation: [SEC Accessing EDGAR Data](https://www.sec.gov/search-filings/edgar-search-assistance/accessing-edgar-data)
and [EDGAR Full Text Search FAQ](https://www.sec.gov/edgar/search/efts-faq.html).

### Latest observed SEC Form D accession index (2.4.5)

Use `GET /api/form-d/observed-index` or MCP `query_form_d_index` to inspect the latest retained SEC index before purchasing an XML archive extract. Filter by exact accession, CIK candidate, form type or filing date; results are bounded to 100 rows per page. Example:

`https://signals.estcheck.com/api/form-d/observed-index?cik=2168696&limit=25`

Each returned index candidate has a separate archive state: `archived_identity_matches`, `index_only`, or `archive_identity_conflict`. A match means stored accession, CIK candidate, reported filing date and form type agree with the retained index. It does not prove that offering terms are correct or the underlying XML body is retained. The archived record's registered source digest is distinct from the index snapshot SHA-256; older `r2_key` values may refer to the index receipt, not a raw XML file. Index-only records are not included as XML-parsed paid export rows. Late dissemination does not make an old filing a newly filed offering.

This view fails closed on stale, missing, tampered or invalid receipts or archive read failures. Exact source scope, per-day provisional coverage and excluded source conflicts are disclosed. An empty result is not proof that no filing exists. No new upstream acquisition or payment operation is performed.

### Latest observed BMC-35 membership versus the historical archive (2.4.4)

The existing `/api/bmc35/search` and paid historical extracts retain archived
observations, even when a notice is no longer present or its effective date
has passed. `/api/bmc35/search?view=latest_snapshot`, the MOTUS page's pending
notice table and `query_pending_cancellations` now use the latest coherent
same-day saved source receipt, checked against its source digest and matching
stored source projections. Conflicting keys, missing rows, and mismatched
source fields are excluded and counted. The last acquisition timestamp and
coverage are explicit; missing/stale/corrupt snapshots are unavailable, not
empty clearance. Census enrichment remains historical. Neither membership
nor absence establishes present insurance, rescission or authority.

### Form D acquisition continuity (2.4.6)

Scheduled ingestion keeps an exact digest-validated predecessor receipt. Observed but not yet XML-acquired accessions that age out of the rolling window remain eligible for recovery, with original index receipt SHA-256 and exact accession/CIK/date/form identity. This recovery queue is separate from current-window membership and never inflates the current coverage denominator. At most five historical attempts share the existing 35 scheduled XML-attempt budget (not extra SEC requests); archive conflicts are not overwritten. The cursor discloses recovery state, pending count, conflicts and queue overflow. Recovery is bounded to 2,000 pending candidates; earlier historical coverage is not established, and index receipts are not proof of offering terms or retained XML bytes.
