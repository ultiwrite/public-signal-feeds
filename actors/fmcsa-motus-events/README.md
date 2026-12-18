# FMCSA MOTUS Insurance Suspensions, Pending BMC-35 Cancellations & New Authorities (Post-L&I)

Real-time US DOT FMCSA MOTUS commercial motor-carrier event extractor built directly on official post-L&I US DOT Socrata datasets (`e67p-xyd5`, `dm5j-zc6c`, `3uet-3z4i`, `az4n-8mr2`, `inys-ebih`) after FMCSA retired legacy `li-public.fmcsa.dot.gov`.

## Why Buyers Use This Actor
- **Commercial Trucking Insurance Agencies & MGAs**: Identify active fleets facing 30-day involuntary BIPD suspension notices or pending BMC-35 cancellations before authority lapses.
- **Freight Factoring, Fuel Cards & Equipment Finance**: Capture newly active MC/USDOT operating authorities on the day they activate, joined with fleet size (`power_units`), driver count, hazmat indicator, and incumbent insurer.
- **Underwriting & Risk Teams**: Obtain verifiable federal event lineage without brittle legacy L&I scrapers.

## Pricing & Unit Economics (Pay-Per-Event Ready)
- Suggested Pay-Per-Event event: `motus-event-record` at **$0.02 / enriched record** (zero monthly platform minimum).
- Estimated Actor compute cost: ~\$0.0004 / record on Apify default memory (~98% gross margin at scale).
- Free live samples and instant Stripe CSV/JSON delivery also available at https://signals.estcheck.com/ and via zero-auth MCP at `POST https://signals.estcheck.com/mcp`.

## Example Input
```json
{
  "eventTypes": ["suspension_notice", "new_authority"],
  "lookbackDays": 3,
  "states": ["TX", "FL", "CA"],
  "minPowerUnits": 2,
  "maxResults": 100
}
```

## Example Output Record
```json
{
  "event_key": "susp:2792286:MC932411:20261217",
  "event_type": "suspension_notice",
  "usdot_number": "2792286",
  "docket_number": "MC932411",
  "legal_name": "EXAMPLE FREIGHT CARRIER LLC",
  "phy_city": "HOUSTON",
  "phy_state": "TX",
  "power_units": 12,
  "total_drivers": 14,
  "hm_ind": "N",
  "incumbent_insurer": "PROGRESSIVE COMMERCIAL CASUALTY CO",
  "event_date": "2026-12-17",
  "effective_date": "2027-01-16",
  "source": "US DOT FMCSA MOTUS Socrata Open Data"
}
```

## Compliance & Data Hygiene
- 100% public US federal government open data (US DOT FMCSA).
- Bulk outputs deliberately omit personal phone numbers and personal email addresses for TCPA/DNC hygiene.
- DWS Offshore Fund / Ultiwrite is not a consumer reporting agency; outputs must not be used for FCRA-regulated personal credit, employment, housing, or personal insurance eligibility decisions.
