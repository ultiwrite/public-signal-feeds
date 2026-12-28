# Incident readiness — public-signal-feeds

Internal runbook draft. **Do not send email, Slack, or customer notices from this document.** The existing outbound-email hold stays in place. This Worker does not send mail.

No production systems were changed while preparing this draft.

## Shared rules

1. Preserve evidence: Worker version from `GET /api/status`, Cloudflare Ray ID, harvest_runs rows, Stripe event IDs. Do not paste webhook secrets or full fulfillment tokens into tickets.
2. Use synthetic reproductions (`node scripts/run-aegis-regression.mjs`) before any production mutation.
3. Entitlement revocation already exists for refunds and disputes; prefer Stripe-side refund/dispute plus confirming `/fulfill` 403 over ad-hoc D1 edits.
4. Public federal-record rows are not Ultiwrite investigation files. Still treat buyer email, checkout session IDs, and fulfillment tokens as confidential.

## Suspected account / fulfillment compromise

Symptoms: unexpected downloads, token sharing, session_id leakage in logs or Referer.

Actions for owners:
- Identify `checkout_session_id` / payment_intent in Stripe (owner console).
- Confirm whether refund or dispute is appropriate; webhook handlers mark refunds and disputes and fulfillment returns 403.
- If a token leaked, current source has no token rotation. Senior review item Y6.

## Suspected customer-data exposure

This service’s confidential fields are primarily `customer_email`, `custom_input`, checkout session IDs, and fulfillment tokens.

Actions:
- Determine whether exposure was a capability URL, D1 access, or a public endpoint.
- Isolated tests currently show public status/funnel/MCP omit synthetic emails. Re-run those tests on the deployed revision.
- Do not dump `realized_payments` into chat.

## Compromised integration credentials

Secrets in scope: `HARVEST_SECRET`, `STRIPE_WEBHOOK_SECRET`, Cloudflare deploy credentials, Apify tokens.

Actions:
- Owner rotates in the secret store. Agents must not rotate.
- After rotation, confirm harvest POST without the new bearer returns 401 in a **non-production** Worker or isolated test.
- Review GitHub secret-scanning alerts (enabled on the repository; this assessment could not list alerts).

## Third-party provider incident

Upstreams: FMCSA Socrata, SEC EDGAR/EFTS, USAspending, Stripe, Cloudflare.

Expected Worker behavior already in source:
- Socrata/SEC retries are bounded; permanent HTTP errors fail the harvest run.
- Search returns 503 `archive_query_unavailable` if D1 fails.
- Stripe webhook rejects bad signatures.

Owners should watch `harvest_runs.status='error'` and `/api/status` completeness cursors. Do not disable public reads solely to hide an upstream outage without a customer notice plan.

## Suspicious automated activity

Search emits 429 after 120 requests/IP/minute. MCP has no application rate limit. Telemetry classifies directory probes and sweep sessions without storing IPs.

Do not add blocking rules in production from this draft. Capture request class, path, and rate-limit headers only.

## Service disruption

Cron: `15 */6 * * *`. Public samples and MCP read D1. If D1 is unavailable, search returns 503; HTML routes may throw. Recovery of D1/R2 is an owner/Cloudflare operation. This assessment did not perform restore.

## Document processing incident

No customer uploads. SEC XML parse failures increment Form D `failed` counts and skip the filing. A malformed public filing should not grant tools or checkout rights. MCP tools remain read-only.

## Privacy-preserving security event schema (proposed, not wired)

If owners later add security events, store only:

```json
{
  "observed_utc": "ISO-8601",
  "event_type": "harvest_unauthorized|webhook_invalid_signature|fulfillment_denied|search_rate_limited",
  "http_status": 401,
  "route": "/api/harvest",
  "traffic_class": "organic_external|internal_probe|synthetic",
  "sku": null
}
```

Do **not** store: buyer email, raw tokens, session IDs, webhook secrets, request bodies, IP addresses, or filing XML.
