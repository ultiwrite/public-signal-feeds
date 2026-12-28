# Defensive control inventory — public-signal-feeds

Assignment: `UW-AEGIS-DEFENSIVE-SECURITY-I`  
Repository: `ultiwrite/public-signal-feeds`  
Assessment date: 2026-12-28  
Repo revision assessed: `main` at `cd77d6e` (Worker `VER = "2.4.1"`)  
Live observation (public GET only): `https://signals.estcheck.com` reported Worker version **2.3.2**

Classifications follow the assignment scale: VERIFIED, PARTIALLY VERIFIED, CONFIGURED BUT UNVERIFIED, DOCUMENTATION ONLY, ABSENT, REQUIRES OWNER REVIEW, NOT APPLICABLE.

Repo tests verify **source behavior in isolation**. They do not prove the currently deployed Worker matches `main`. Live header and version checks are observational only.

This product publishes public federal records. Bank statements, tax files, SSNs, EINs, beneficial-ownership packets, and Ultiwrite investigation reports are **out of scope** here.

---

## 1. Authentication

| Control | Classification | Evidence |
| --- | --- | --- |
| Public MCP/search/sample reads require no end-user login | VERIFIED | `worker/src/index.js` `/mcp` and sample routes; README “No Auth Required for Read/Lookup”; `aegisDefensive.test.mjs` public MCP calls succeed without credentials |
| Harvest trigger requires `HARVEST_SECRET` bearer | VERIFIED | `worker/src/index.js` POST `/api/harvest`; `aegisDefensive.test.mjs` rejects missing/wrong/empty secrets; `socrataRetry.test.mjs` uses fixture bearer |
| Stripe webhook HMAC-SHA256 with 300s timestamp window | VERIFIED | `verifyStripeSig` in `worker/src/index.js`; unsigned rejection in `commercialFulfillment.test.mjs`; stale/tamper/missing-secret cases in `aegisDefensive.test.mjs` |
| Session cookies / OAuth login for this Worker | NOT APPLICABLE | No cookie session store in Worker source; live HTTPS homepage sent no `Set-Cookie` |
| `/api/backfill-v2` POST authentication | ABSENT | `worker/src/index.js` POST `/api/backfill-v2` checks only a per-step D1 lock. No bearer check. Not exercised against production. See YELLOW review. |

## 2. Authorization

| Control | Classification | Evidence |
| --- | --- | --- |
| Paid download requires paid, unrefunded token and known SKU | VERIFIED | `/fulfill/download` in `worker/src/index.js`; refund/dispute tests in `commercialFulfillment.test.mjs` and `aegisDefensive.test.mjs` |
| Recurring feed downloads limited to purchased streams | VERIFIED | `PAID_FEED_STREAMS`; `commercialFulfillment.test.mjs` MOTUS vs Form D scope tests. Repo is 2.4.1; live `/api/status` reported 2.3.2, so production stream-scope is **REQUIRES OWNER REVIEW** until deploy state is confirmed |
| Custom backfill bound to purchased scope; query expansion rejected | VERIFIED | `worker/src/backfillScope.js`; `backfillScope.test.mjs` |
| Checkout contract binds payment link, mode, amount, currency, family | VERIFIED | `matchesPublicCheckoutContract`; `telemetryConversion.test.mjs` |
| MCP tools cannot invoke harvest, refunds, or billing mutations | VERIFIED | `tools/list` readOnlyHint; unknown tool 404 in `aegisDefensive.test.mjs` |
| Administrative UI / role model | NOT APPLICABLE | No admin console in this repository |

## 3. Tenant isolation

| Control | Classification | Evidence |
| --- | --- | --- |
| Multi-organization tenant model | NOT APPLICABLE | No org/account tables. Buyers are identified by Stripe checkout session + fulfillment token |
| Two paid buyers cannot read each other’s dossier via token swap | VERIFIED | Synthetic buyers A/B in `aegisDefensive.test.mjs`: token A returns USDOT 1001 only; token B returns USDOT 2002 only |
| Fulfillment page for buyer A omits buyer B token and both emails | VERIFIED | Same test; authorized page still contains buyer A’s own token so downloads continue to work |
| Capability URLs (`session_id`, `token`) as bearer secrets | PARTIALLY VERIFIED | Possession of the URL grants access; tokens are unguessable UUIDs in webhook handler, but they do not expire in source. Owner review for TTL/rotation |

## 4. Session management

| Control | Classification | Evidence |
| --- | --- | --- |
| Browser session cookies | NOT APPLICABLE | No cookie issuance in Worker responses observed in source or live homepage headers |
| MCP session IDs | NOT APPLICABLE | Streamable HTTP MCP handler is request/response JSON-RPC without server session store |

## 5. Customer document confidentiality

| Control | Classification | Evidence |
| --- | --- | --- |
| Bank statements, tax docs, SSNs, EINs, investigation reports | NOT APPLICABLE | Not collected or stored by this Worker |
| Buyer email stored on `realized_payments` | VERIFIED (storage exists) | Webhook insert in `worker/src/index.js`. Public `/api/status`, `/api/funnel`, `/api/control-plane`, MCP status, and samples omitted synthetic emails in `aegisDefensive.test.mjs` |
| Fulfillment HTML/JSON omit buyer email and webhook secrets | VERIFIED | `aegisDefensive.test.mjs` |
| TCPA hygiene: bulk MOTUS samples omit phones/emails | VERIFIED | Sample CSV headers; MOTUS sample SELECT list in `worker/src/index.js`; actor README |
| BMC-35 public sample omits `policy_no` | VERIFIED | Sample SELECT list omits `policy_no`; paid `SELECT *` for BMC-35 includes `policy_no` for entitled downloads |
| Live `/api/dot/:usdot` returns upstream census payload | PARTIALLY VERIFIED | `lookupDot` returns Socrata census/insurance objects as received. Public-record content; not independently field-filtered |

## 6. Storage access

| Control | Classification | Evidence |
| --- | --- | --- |
| D1 binding `DB` / R2 binding `ARCHIVE` | CONFIGURED BUT UNVERIFIED | `worker/wrangler.toml`. Production ACL, public-bucket flags, and key prefixes were not inspected (no production credential use) |
| R2 objects keyed by SHA-256 content hash | VERIFIED (source) | `putR2` in `worker/src/index.js`. Restore from R2 not empirically exercised |
| Paid responses `cache-control: private, no-store` | VERIFIED | Fulfillment handlers; live empty `/fulfill` returned `private, no-store` on 2026-12-28 |

## 7. Encryption

| Control | Classification | Evidence |
| --- | --- | --- |
| HTTPS available on `signals.estcheck.com` | VERIFIED (observational) | Live HTTPS GET `/` returned HTTP/2 200 via Cloudflare on 2026-12-28 |
| HTTP requests redirected to HTTPS | ABSENT (live observation) | Live `GET http://signals.estcheck.com/` returned HTTP/1.1 200 with HTML body, no redirect. YELLOW |
| HSTS | ABSENT (live observation) | HTTPS homepage response lacked `Strict-Transport-Security`. YELLOW |
| Application-level field encryption of buyer email | ABSENT | Email stored as plaintext D1 column `customer_email` |
| D1/R2 encryption at rest | CONFIGURED BUT UNVERIFIED | Relies on Cloudflare platform defaults; not independently verified in this assessment |

## 8. Data retention

| Control | Classification | Evidence |
| --- | --- | --- |
| Archive retention / deletion schedule | DOCUMENTATION ONLY / ABSENT | No retention TTL, purge job, or deletion API in Worker source |
| Search rate-limit row cleanup | PARTIALLY VERIFIED | Opportunistic `DELETE FROM search_rate_limits WHERE expires_at < ?` in `worker/src/search.js` |
| Telemetry retention | ABSENT | `mcp_telemetry_events` and `commercial_funnel_events` have no documented TTL |

## 9. Data deletion

| Control | Classification | Evidence |
| --- | --- | --- |
| Buyer data deletion / DSAR workflow | ABSENT | No delete endpoint or documented process in this repository |
| Refund/dispute revokes download entitlement | VERIFIED | Webhook handlers + fulfillment 403 tests. Ledger row is retained |

## 10. Request validation

| Control | Classification | Evidence |
| --- | --- | --- |
| Search query length, enums, dates, limits | VERIFIED | `worker/src/search.js`; `search.test.mjs` HTTP 400 cases |
| USDOT path validation | VERIFIED | `lookupDot` digit filter; invalid `/api/dot/not-a-dot` returns 400 in `aegisDefensive.test.mjs` |
| HTML escaping of reflected query/custom input | VERIFIED | `esc()`; Form D filter and fulfill XSS fixtures in `aegisDefensive.test.mjs` |
| CSV formula neutralization | VERIFIED | `csv()` / `csvSafeCell`; commercial and backfill tests |
| SQL parameterization on search and MCP filters | VERIFIED | Bound statements; SQL-like MCP `event_type` returned 0 rows and left table intact |
| MCP JSON parse failure | VERIFIED | HTTP 400 parse error |

## 11. Rate limiting

| Control | Classification | Evidence |
| --- | --- | --- |
| Indexed search 120 req/IP/minute | VERIFIED (repo + live header) | `RATE_LIMIT_PER_MINUTE = 120`; isolated 121st request 429 in `aegisDefensive.test.mjs`; live GET `/api/motus/search?limit=1` returned `x-ratelimit-limit: 120` |
| Search rate limit fail-open on D1 errors | VERIFIED | Source catch returns allowed; isolated test with synthetic store failure still returned 200 |
| MCP, sample, HTML, `/api/dot`, fulfillment rate limits | ABSENT | No application limiter on those routes |
| Auth throttling | NOT APPLICABLE | No password login |
| Harvest concurrency lock | PARTIALLY VERIFIED | Cron + authenticated POST exist; no distributed harvest mutex beyond backfill step lock |

## 12. Resource consumption controls

| Control | Classification | Evidence |
| --- | --- | --- |
| Free MCP row cap 100; samples 50; search max limit 100 / offset 5000 | VERIFIED | MCP `lim`; sample LIMIT 50; `search.js` constants; existing tests |
| Backfill max 5000 rows; refuse silent truncation | VERIFIED | `MAX_BACKFILL_ROWS`; `backfillScope.test.mjs` |
| Form D ingest page cap and polite delay | VERIFIED | `FORM_D_MAX_PAGES`, `SEC_POLITE_DELAY_MS`; `formd.test.mjs` |
| Socrata retry bound | VERIFIED | `socrataRetry.test.mjs` |
| Customer file upload limits | NOT APPLICABLE | No upload endpoint |

## 13. Payment integrity

| Control | Classification | Evidence |
| --- | --- | --- |
| Webhook signature required | VERIFIED | See Authentication |
| Live-mode events only | VERIFIED | `if (!ev.livemode)` ignore; `aegisDefensive.test.mjs` |
| Idempotent checkout insert | VERIFIED | `INSERT OR IGNORE`; duplicate webhook tests |
| Amount/link/SKU contract | VERIFIED | `telemetryConversion.test.mjs` |
| Open redirect on `/go/continue` | VERIFIED | Allowlist in `telemetryConversion.js`; attacker SKU 400 |

## 14. Webhook authentication

| Control | Classification | Evidence |
| --- | --- | --- |
| Stripe-Signature verification | VERIFIED | Isolated tests listed above |
| Production webhook secret presence/rotation | REQUIRES OWNER REVIEW | Secret is an env binding, not in git. Not inspected |

## 15. Administrative access

| Control | Classification | Evidence |
| --- | --- | --- |
| Harvest admin bearer | VERIFIED (source) | POST `/api/harvest` |
| Public operational JSON (`/api/control-plane`, `/api/funnel`, `/api/status`) | REQUIRES OWNER REVIEW | Unauthenticated GET. Live control-plane returned cash totals and `stripe_account`. Buyer emails were not in isolated public responses |
| Unauthenticated backfill drain | ABSENT auth | See Authentication |

## 16. API credentials

| Control | Classification | Evidence |
| --- | --- | --- |
| Worker secrets not committed | VERIFIED (repo scan of source) | `HARVEST_SECRET` / `STRIPE_WEBHOOK_SECRET` referenced as `env.*` only. Test files use obvious fixtures |
| `.gitignore` for local secret files | VERIFIED after this change | `.gitignore` added for `.dev.vars`, `.env*`, `.wrangler/` |
| GitHub secret scanning | CONFIGURED BUT UNVERIFIED | GitHub API reported secret scanning and push protection **enabled**. Alert listing returned 403 to this integration |
| IndexNow key in source | NOT APPLICABLE as a secret | Public IndexNow verification token served at `/{key}.txt` by design |

## 17. MCP permissions

| Control | Classification | Evidence |
| --- | --- | --- |
| Read-only tool annotations | VERIFIED | `tools/list`; `aegisDefensive.test.mjs` |
| MCP Apps UI empty CSP connect/resource domains | VERIFIED (source) | `SIGNALS_UI_META.ui.csp` empty domain lists; UI uses `textContent` |
| Zero-auth MCP is intentional public read | DOCUMENTATION ONLY + VERIFIED behavior | README and SKILL.md; no auth middleware |

## 18. AI data handling

| Control | Classification | Evidence |
| --- | --- | --- |
| Worker does not call an LLM | VERIFIED | No model client in `worker/src/` |
| MCP clients may forward tool results to models | REQUIRES OWNER REVIEW | Out of this Worker’s process boundary |
| Untrusted Form D XML treated as data | VERIFIED | Regex/tag parse in `formd.js`; no instruction execution |
| Prompt injection from uploaded customer files | NOT APPLICABLE | No customer document upload path |

## 19. Logging

| Control | Classification | Evidence |
| --- | --- | --- |
| Worker application `console.log` of requests | ABSENT (no such logging) | No `console.*` in `worker/src/` |
| Telemetry stores event type, sanitized tool, traffic class, host hint | VERIFIED | `recordSignalsTelemetry`; isolated test confirmed IP, email, and query strings were not stored |
| Harvest errors stored in D1 `harvest_runs.error` | PARTIALLY VERIFIED | Error message strings only; no redaction helper. Current messages are upstream HTTP/status text |
| Narrow logging redaction code change | NOT APPLICABLE this cycle | No demonstrated secret/PII log sink in Worker source; tests lock current non-leak behavior |

## 20. Monitoring

| Control | Classification | Evidence |
| --- | --- | --- |
| Harvest run receipts | VERIFIED (source) | `harvest_runs` inserts on success/failure |
| Privacy-preserving MCP telemetry | VERIFIED | Telemetry schema and tests |
| Authz denial metrics / paging | ABSENT | 401/403 responses are not written to a security event table |
| Cloudflare NEL headers | CONFIGURED BUT UNVERIFIED | Live responses included `nel` / `report-to`. Alert routing not inspected |
| GitHub CodeQL workflow | CONFIGURED BUT UNVERIFIED | Dynamic workflow `github-code-scanning/codeql` is active. Alert API returned 403 |

## 21. Dependency management

| Control | Classification | Evidence |
| --- | --- | --- |
| Worker third-party npm dependencies | NOT APPLICABLE | Worker has no `package.json`; runtime is Cloudflare Workers + Web Crypto |
| Apify actors depend on `apify@^3.2.0` | PARTIALLY VERIFIED | `actors/*/package.json`; **no lockfile**; Docker `npm install` without pin |
| Dependabot security updates | ABSENT / disabled | GitHub repository metadata: `dependabot_security_updates: disabled` |
| Root CI test workflow | ABSENT | Only GitHub dynamic CodeQL workflow listed |

## 22. Backup and recovery

| Control | Classification | Evidence |
| --- | --- | --- |
| SHA-256 content-addressed R2 snapshots | CONFIGURED BUT UNVERIFIED | `putR2` writes; restore drill not run (would touch production archive if done live; isolated tests stub ARCHIVE) |
| D1 backup / PITR | REQUIRES OWNER REVIEW | No backup config in repo |
| In-memory synthetic rebuild of query fixtures | VERIFIED | Existing and AEGIS tests recreate schema in SQLite |
| Documented RTO/RPO | ABSENT | None stated; none invented here |

## 23. Incident response

| Control | Classification | Evidence |
| --- | --- | --- |
| Written IR runbooks in repo before this assessment | ABSENT | No prior SECURITY.md or IR doc |
| IR procedures prepared in this assessment | DOCUMENTATION ONLY | `docs/aegis/INCIDENT_READINESS.md`. No alerts sent |
| Outbound email hold | NOT APPLICABLE / preserved | This Worker does not send email |

## 24. HTTP / browser hygiene

| Control | Classification | Evidence |
| --- | --- | --- |
| `x-content-type-options: nosniff` on HTML | VERIFIED | `htmlR`; live homepage |
| Referrer-Policy on HTML | VERIFIED | `strict-origin-when-cross-origin` on public HTML; `no-referrer` on paid fulfill with session |
| CORS `*` on JSON APIs | VERIFIED (intentional public read) | `jsonR` / search responses; live MCP GET |
| CSP, frame-ancestors, Permissions-Policy | ABSENT | Not set in Worker; not present on live homepage |
| Cookie flags | NOT APPLICABLE | No cookies |
| HEAD requests for search | PARTIALLY VERIFIED | Live HEAD `/api/form-d/search` returned 404 while GET returned 200. Worker `fetch` does not special-case HEAD |

## 25. File processing safety

| Control | Classification | Evidence |
| --- | --- | --- |
| Customer upload / archive expansion / OCR | NOT APPLICABLE | No upload pipeline |
| SEC XML parse of public filings | PARTIALLY VERIFIED | Bounded ingest; regex parser; no XXE-capable XML DOM. No explicit max XML byte cap in source |

## 26. Supply chain / SBOM

See [`SBOM.md`](SBOM.md). Classification: PARTIALLY VERIFIED inventory from manifests; actor installs are unpinned.

---

## Control summary counts (this inventory)

Counts are of the rows above, not a risk score.

- VERIFIED: authentication of harvest/webhook, paid entitlement checks in source, search validation/rate-limit (repo), telemetry minimization, payment contract, HTML/CSV escaping
- PARTIALLY VERIFIED: capability URLs, fail-open rate limit, live vs repo version drift, actor dependency pins
- ABSENT: HTTP→HTTPS redirect (live), HSTS (live), CSP, MCP/HTML rate limits, retention/deletion, `/api/backfill-v2` auth, root CI tests
- REQUIRES OWNER REVIEW: public control-plane exposure, production secret handling, D1/R2 backup, whether production 2.3.2 includes later fulfillment fixes
- NOT APPLICABLE: bank/tax/SSN document handling, org tenancy, customer uploads, Worker npm lockfile
