# Historical SEC Form D extract (operator workflow)

Use an independently downloaded, SHA-256-pinned official quarterly SEC ZIP for a
historical issuer or primary-state date-bounded extract. This is a preparation
utility for a separately scoped investigation/backfill request, not a change
to the live checkout or delivered XML-based dossier. It does not fetch the
internet, make payment requests, write D1/R2, or accept an order.

1. Confirm that the requested CIK or primary US state and dates are exactly
   within the authorized customer scope. Do not broaden a purchased scope.
   A request for XML, a broader historical period, or another filter is not
   satisfied by this extract alone.
2. Locate the quarter on the [SEC's official Form D data sets page](https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets).
   Download that exact link separately under current SEC fair-access rules and
   compute and preserve its SHA-256 with the download receipt. A locally
   supplied URL and digest identify inputs; the utility itself does not prove
   their authenticity or fetch/certify the source.
3. Set VERIFIED_SHA256 to the digest already recorded in the download receipt. Run the standard-library-only command. For a single CIK use `--cik`;
   alternatively, use `--primary-state CA`. Keep private scopes and outputs
   outside version control.

```sh
python3 cli/formd-quarterly.py /path/to/2026q3_d.zip \
  --source-url https://www.sec.gov/files/datastandardsinnovation/data/form-d-data-sets/2026q3_d.zip \
  --sha256 "$VERIFIED_SHA256" \
  --from-date 2026-07-01 --to-date 2026-09-30 --primary-state CA > extract.json
sha256sum extract.json
```

4. Review `status`, `held_filings`, scope, source URL, archive and table hashes,
   row counts, and filing links. A held record or source/identity failure is
   not a successful complete delivery. Cross-check any material discrepancy
   against the original EDGAR filing. For paid orders, use the existing
   exact-SKU/payment/scope review; this workflow makes no fulfillment or
   entitlement changes. Do not claim the archive's current coverage improved.

One filing is returned once by accession; matched co-issuer and primary roles
are distinct. Exact reported amounts are decimal strings with distinct zero,
not-reported, and indefinite states. Prior accessions are retained but not
asserted to be a verified amendment chain. No amounts are aggregated into
new proceeds. The extract excludes contact fields, street addresses, related
people and signatures; it reads only the three relevant tables and projects
allowlisted fields. No full source ZIP or generated extract is committed.

The SEC's quarterly flattened release is not a substitute for the original
filing. Its publication cutoff can omit filings at quarter-end; the result
does not establish absence from all EDGAR records. Newer quarters may change
schemas and must fail explicitly rather than silently adapt. One quarter,
one exact CIK or primary state, and at most 5,000 result/held rows per extract;
oversized or ambiguous input fails without a partial output.

## Reproduced public-source review (2027-01-01)

The official 2026 Q3 release downloaded on Jan 1 had 3,652,689 bytes and 15,952 distinct submissions/offerings,
16,160 issuer rows. The California primary-issuer scope returned 1,897 filings
(1,330 D and 567 D/A), zero held rows; an exact co-issuer CIK 2142257 matched
one filing with primary CIK 2142261. The [official EDGAR index](https://www.sec.gov/Archives/edgar/data/2142261/000214226126000001/0002142261-26-000001-index.htm)
was separately retrieved successfully. These are source-rehearsal counts,
not XML acquisitions, buyer orders or capital raised.

- ZIP SHA-256: `03669a23e724645a8bbcad51822cf7f4b27f91c3f2bedac9dcff3c23e68e84bf`
- CA extract SHA-256: `1293e66196b2b2982e15843bfd3b1503f177e6bff083f9cadf6625234e2fb98f`
- Co-issuer extract SHA-256: `a13917b9d8ea3ce58a0fce56bc50436b32ee2800ef6654291abc0dc167c717be`

Run the focused controls:

```sh
python3 -m unittest discover -s cli -p 'formd_quarterly_test.py'
```
