# Security

This repository serves **DWS Public Signals (EstCheck)**: public federal records, a zero-auth read MCP, and Stripe-backed paid exports.

Internal defensive evidence for assignment `UW-AEGIS-DEFENSIVE-SECURITY-I` lives in [`docs/aegis/`](docs/aegis/). Those documents are engineering records, not a certification, penetration test, or customer trust-center publication.

## Scope

- Public reads of FMCSA MOTUS, BMC-35, SEC Form D, and USAspending archives
- Paid fulfillment after Stripe webhook verification
- CLI, MCP, and Apify actor packaging in this repository

This service does **not** ingest bank statements, tax documents, SSNs, or Ultiwrite investigation files. Those controls belong to other Ultiwrite repositories.

## Reporting

Report suspected vulnerabilities privately to the repository owners. Do not include live customer emails, checkout session IDs, fulfillment tokens, or webhook secrets in public issues.

## Safe local verification

```sh
node scripts/run-aegis-regression.mjs
```

The runner uses in-memory synthetic fixtures only. Do not point it at production D1, R2, Stripe, or harvest endpoints.
