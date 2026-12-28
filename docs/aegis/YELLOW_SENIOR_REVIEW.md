# YELLOW proposals — senior engineering review

These items are **not implemented** in this draft PR. Several would change production behavior, customer access, or infrastructure.

Do not treat this list as authorization to deploy.

## Y1. Authenticate `POST /api/backfill-v2`

**Current:** Step-locked harvest drain with no bearer check (`worker/src/index.js`).  
**Risk:** Unauthenticated callers who know the path can trigger ingest work against D1/R2 and upstream APIs.  
**Proposal:** Require the same `HARVEST_SECRET` bearer as `/api/harvest`, or retire the route if the one-time drain is complete.  
**Why YELLOW:** Authorization change; could break an existing operator runbook.  
**Not done:** Production POST was not sent.

## Y2. Review public operational endpoints

**Current:** Unauthenticated `GET /api/control-plane`, `/api/funnel`, `/api/status` expose archive stats, paid-order counts, realized cash, and (control-plane) Stripe account identifier, leases, distribution, and human queue.  
**Proposal:** Keep a public coverage subset; move cash, Stripe account, leases, and human queue behind operator auth.  
**Why YELLOW:** Authorization/monitoring change; CLI `control-plane` and README currently advertise the public JSON.

## Y3. HTTP to HTTPS redirect and HSTS

**Live observation 2026-12-28:** `GET http://signals.estcheck.com/` returned 200 HTML with no redirect. HTTPS responses lacked `Strict-Transport-Security`.  
**Proposal:** Cloudflare “Always Use HTTPS” plus HSTS, after confirming Stripe, MCP Apps, and checkout redirects.  
**Why YELLOW:** Infrastructure / header enforcement.

## Y4. Security headers (CSP, frame protections, Permissions-Policy)

**Current:** HTML sets `nosniff` and Referrer-Policy only.  
**Proposal:** Report-only CSP first, compatible with inline Worker HTML/CSS and MCP Apps.  
**Why YELLOW:** Header enforcement can break checkout, embeds, or MCP UI.

## Y5. Rate-limit policy beyond indexed search

**Current:** Search is 120/IP/minute and fail-open. MCP, `/api/dot`, samples, HTML, and fulfillment have no app limiter.  
**Proposal:** Evaluate Cloudflare rate limits that preserve legitimate MCP directory traffic.  
**Why YELLOW:** Rate-limit changes can affect customers and agents. Production limits were not modified. Isolated tests recorded current search behavior only.

## Y6. Capability URL lifetime

**Current:** `/fulfill?session_id=` and `/fulfill/download?token=` remain valid while the order stays paid and unrefunded. Tokens do not expire in source.  
**Proposal:** Optional TTL, rotation, or Stripe customer-portal retrieval.  
**Why YELLOW:** Changes paid customer recovery paths.

## Y7. Buyer email retention and deletion

**Current:** `customer_email` stored for returning-purchase detection; no deletion workflow.  
**Proposal:** Retention schedule and DSAR procedure.  
**Why YELLOW:** Customer data processing / retention policy.

## Y8. Dependency and CI hygiene

**Current:** Apify actors have `apify@^3.2.0` and no lockfile; Dependabot security updates disabled; no repo test workflow.  
**Proposal:** Commit lockfiles, enable Dependabot, add a non-deploying CI test workflow.  
**Why YELLOW:** Dependency/CI changes. No package upgrades were made in this PR.

## Y9. Production version drift

**Live `/api/status` on 2026-12-28:** version `2.3.2`.  
**Repo `main`:** `2.4.1`, including paid-feed stream scoping and later checkout-contract tests.  
**Proposal:** Owner confirms intended production revision before relying on 2.4.1 controls in production.  
**Why YELLOW:** Deployment decision. This assessment did not deploy.

## Y10. HEAD handling

**Live:** HEAD on search returned 404; GET succeeded.  
**Proposal:** Treat HEAD as GET for public read routes if monitors require it.  
**Why YELLOW:** HTTP behavior change.

## Explicitly not proposed as silent code changes

- Authentication architecture for public MCP reads
- Pricing, SKUs, Stripe links, or fulfillment formats
- Cloudflare WAF, D1, R2, or secret rotation
- Weakening existing tests
