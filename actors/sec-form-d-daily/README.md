# SEC EDGAR Form D & D/A Daily Private Capital Offerings (XML-Parsed)

Extracts and cleanly parses every newly filed US SEC EDGAR Form D and Form D/A private placement directly from official `primary_doc.xml` — returning structured issuer identity, exact offering size, amount sold, minimum investment, industry group, lead executive officer/GP, and broker-dealer compensation flags.

## Why Buyers Use This Actor
- **D&O Insurance Brokers, Fund Administrators & Commercial Banks**: Spot newly capitalized private funds and operating companies immediately upon Regulation D filing.
- **M&A Advisors, B2B Sales & Institutional Research**: Filter structured daily filings by state, industry group (`Technology`, `Pooled Investment Fund`, `Real Estate`, `Biotechnology`, etc.), and minimum offering size without writing custom XML parsers.

## Pricing & Unit Economics (Pay-Per-Event Ready)
- Suggested Pay-Per-Event event: `form-d-filing-parsed` at **$0.02 / parsed filing** (zero monthly platform minimum).
- Estimated Actor compute cost: ~\$0.0005 / filing on Apify default memory (~97.5% gross margin at scale).
- Free live samples and instant Stripe CSV/JSON delivery also available at https://signals.estcheck.com/form-d and via zero-auth MCP at `POST https://signals.estcheck.com/mcp`.

## Example Input
```json
{
  "lookbackDays": 2,
  "stateFilter": "CALIFORNIA",
  "industryFilter": "Technology",
  "minOfferingUsd": 1000000,
  "maxFilings": 100
}
```

## Example Output Record
```json
{
  "accession_no": "0001234567-26-000042",
  "form_type": "D",
  "file_date": "2026-12-18",
  "entity_name": "EXAMPLE AI INFRASTRUCTURE INC.",
  "cik": "0001999999",
  "state": "CALIFORNIA",
  "city": "SAN FRANCISCO",
  "industry_group": "Technology",
  "total_offering_usd": 12500000,
  "total_sold_usd": 8400000,
  "minimum_investment_usd": 50000,
  "lead_related_person": "Jane Doe (Executive Officer)",
  "has_broker_dealer": false,
  "edgar_url": "https://www.sec.gov/Archives/edgar/data/1999999/000123456726000042/primary_doc.xml"
}
```

## Compliance & Provenance
- 100% official US SEC EDGAR public filings (`sec.gov`).
- Respects SEC EDGAR User-Agent policy and polite rate limits.
- Public corporate filing facts only; not investment advice or a solicitation.
