#!/usr/bin/env python3
"""Offline, bounded, source-bound historical Form D extract (not the live XML archive)."""
import argparse
import csv
import datetime as dt
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path

MAX_ZIP = 40_000_000
MAX_TABLE = 32_000_000
MAX_ROWS = 100_000
MAX_OUTPUT = 5_000
BASE = "https://www.sec.gov"
SOURCE_PATH = re.compile(r"/files/(?:structureddata|datastandardsinnovation)/data/form-d-data-sets/(\d{4})q([1-4])_d\.zip")
ACC = re.compile(r"\d{10}-\d{2}-\d{6}")
MONTHS = dict(zip("JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(), range(1, 13)))
STATES = set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP".split())
FIELDS = {
    "FORMDSUBMISSION": {"ACCESSIONNUMBER", "FILING_DATE", "SUBMISSIONTYPE", "TESTORLIVE"},
    "ISSUERS": {"ACCESSIONNUMBER", "IS_PRIMARYISSUER_FLAG", "CIK", "ENTITYNAME", "STATEORCOUNTRY", "ENTITYTYPE"},
    "OFFERING": {"ACCESSIONNUMBER", "INDUSTRYGROUPTYPE", "ISAMENDMENT", "PREVIOUSACCESSIONNUMBER",
                 "TOTALOFFERINGAMOUNT", "TOTALAMOUNTSOLD", "MINIMUMINVESTMENTACCEPTED", "TOTALREMAINING"},
}
LIMITATIONS = [
    "SEC quarterly flattened as-filed data; not a primary XML retrieval, independent confirmation, or complete EDGAR history.",
    "Publication quarter may omit filings after SEC's quarter-end cutoff; a zero result is only absence from this supplied release and scope.",
    "Amounts are per-filing reported USD values; D/A amendments can restate cumulative amounts. Do not sum as new capital or attribute offering totals to individual co-issuers.",
    "Issuer state is the primary issuer's reported state or country code, not incorporation, operating geography, or investor location.",
    "No street addresses, telephone numbers, signatures, recipients, or related-person records are read into the extract.",
]

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def sec_date(value):
    m = re.fullmatch(r"(\d{2})-([A-Z]{3})-(\d{4})", value)
    if not m or m[2] not in MONTHS:
        raise ValueError("Invalid SEC filing date")
    return dt.date(int(m[3]), MONTHS[m[2]], int(m[1]))

def cik(value):
    if not re.fullmatch(r"\d{1,10}", value) or int(value) == 0:
        raise ValueError("Invalid CIK")
    return str(int(value))

def money(value, indefinite=False):
    if indefinite and value == "Indefinite":
        return {"value_usd": None, "state": "reported_indefinite"}
    if not value:
        return {"value_usd": None, "state": "not_reported"}
    if not re.fullmatch(r"\d{1,30}", value):
        raise ValueError("Invalid amount")
    return {"value_usd": str(int(value)), "state": "reported"}

def table(z, table_name, expected_folder):
    found = [n for n in z.infolist() if n.filename in (table_name + ".tsv", expected_folder + "/" + table_name + ".tsv")]
    if len(found) != 1 or found[0].file_size > MAX_TABLE:
        raise ValueError("Missing, duplicate or excessive table: " + table_name)
    with z.open(found[0]) as f:
        raw = f.read(MAX_TABLE + 1)
    if len(raw) > MAX_TABLE or len(raw) != found[0].file_size:
        raise ValueError("Table byte limit/length mismatch: " + table_name)
    reader = csv.DictReader(io.StringIO(raw.decode("utf-8-sig"), newline=""), delimiter="\t")
    if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames) or not FIELDS[table_name] <= set(reader.fieldnames):
        raise ValueError("Unexpected table schema: " + table_name)
    rows = []
    for row in reader:
        if len(rows) >= MAX_ROWS or None in row or any(v is None for v in row.values()):
            raise ValueError("Malformed or excessive table rows: " + table_name)
        if not ACC.fullmatch(row["ACCESSIONNUMBER"]):
            raise ValueError("Invalid accession")
        rows.append(({k: row[k] for k in FIELDS[table_name]}, reader.line_num))
    return rows, {"member": found[0].filename, "sha256": digest(raw), "row_count": len(rows)}

def index_unique(rows):
    result = {}
    for row, line in rows:
        acc = row["ACCESSIONNUMBER"]
        if acc in result:
            raise ValueError("Duplicate submission/offering accession")
        result[acc] = (row, line)
    return result

def extract(raw, source_url, expected_sha256, from_date, to_date, *, issuer_cik=None, primary_state=None):
    path = source_url.removeprefix(BASE) if source_url.startswith(BASE + "/") else ""
    m = SOURCE_PATH.fullmatch(path)
    if not m or not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
        raise ValueError("Expected official SEC quarterly ZIP URL and pinned SHA-256")
    if len(raw) > MAX_ZIP or digest(raw) != expected_sha256:
        raise ValueError("ZIP byte limit or digest mismatch")
    year, quarter = int(m[1]), int(m[2])
    start = dt.date(year, 3 * quarter - 2, 1)
    end = (dt.date(year + 1, 1, 1) if quarter == 4 else dt.date(year, 3 * quarter + 1, 1)) - dt.timedelta(days=1)
    a, b = dt.date.fromisoformat(from_date), dt.date.fromisoformat(to_date)
    if not start <= a <= b <= end:
        raise ValueError("Requested bounds must be inside one publication quarter")
    if (issuer_cik is None) == (primary_state is None):
        raise ValueError("Specify exactly one CIK or primary US state")
    if issuer_cik is not None:
        issuer_cik = cik(issuer_cik)
    elif primary_state not in STATES:
        raise ValueError("Invalid primary US state")
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        names = {}
        tables = {}
        folder = f"{year}Q{quarter}_d"
        for name in FIELDS:
            tables[name], names[name] = table(z, name, folder)
    submissions = index_unique(tables["FORMDSUBMISSION"])
    offerings = index_unique(tables["OFFERING"])
    all_issuers = {}
    for row, line in tables["ISSUERS"]:
        all_issuers.setdefault(row["ACCESSIONNUMBER"], []).append((row, line))
    if submissions.keys() != offerings.keys() or submissions.keys() != all_issuers.keys():
        raise ValueError("Incomplete or unmatched accession-level join")
    # An unknown primary or ambiguous issuer key makes geographic/CIK exclusion unsafe.
    for issuers in all_issuers.values():
        if (sum(r["IS_PRIMARYISSUER_FLAG"] == "YES" for r, _ in issuers) != 1
                or any(r["IS_PRIMARYISSUER_FLAG"] not in {"YES", "NO"} for r, _ in issuers)):
            raise ValueError("Ambiguous primary issuer")
        ids = [cik(r["CIK"]) for r, _ in issuers]
        if len(set(ids)) != len(ids):
            raise ValueError("Duplicate issuer identity")
    rows, held, counts = [], [], {"D": 0, "D/A": 0}
    for acc, (s, sline) in sorted(submissions.items()):
        filed = sec_date(s["FILING_DATE"])
        if not a <= filed <= b or s["TESTORLIVE"] != "LIVE":
            continue
        issuers = all_issuers[acc]
        primary = [(r, l) for r, l in issuers if r["IS_PRIMARYISSUER_FLAG"] == "YES"]
        matches = [(r, l) for r, l in issuers if issuer_cik is not None and cik(r["CIK"]) == issuer_cik]
        if issuer_cik is not None and not matches:
            continue
        if primary_state is not None and not any(r["STATEORCOUNTRY"] == primary_state for r, _ in primary):
            continue
        # Scope-relevant malformed rows are held with their source identity rather than silently fabricated.
        try:
            pr, pline = primary[0]
            pid = cik(pr["CIK"])
            if not pr["ENTITYNAME"].strip():
                raise ValueError("Missing primary issuer name")
            o, oline = offerings[acc]
            form = s["SUBMISSIONTYPE"]
            if form not in counts or o["ISAMENDMENT"] != ("true" if form == "D/A" else "false"):
                raise ValueError("Submission/amendment mismatch")
            prev = o["PREVIOUSACCESSIONNUMBER"]
            if (form == "D/A" and (not ACC.fullmatch(prev) or prev == acc)) or (form == "D" and prev):
                raise ValueError("Unverified previous accession")
            amounts = {k.lower(): money(o[k], k in {"TOTALOFFERINGAMOUNT", "TOTALREMAINING"})
                       for k in ("TOTALOFFERINGAMOUNT", "TOTALAMOUNTSOLD", "MINIMUMINVESTMENTACCEPTED", "TOTALREMAINING")}
            match = matches[0] if issuer_cik is not None else primary[0]
            rows.append({"accession_no": acc, "file_date": filed.isoformat(), "form_type": form,
                         "primary_issuer": {"cik": pid, "entity_name": pr["ENTITYNAME"], "entity_type": pr["ENTITYTYPE"],
                                            "reported_state_or_country": pr["STATEORCOUNTRY"]},
                         "scope_match": {"cik": cik(match[0]["CIK"]), "role": "primary" if match[0]["IS_PRIMARYISSUER_FLAG"] == "YES" else "co_issuer"},
                         "issuer_count": len(issuers), "industry": o["INDUSTRYGROUPTYPE"], "previous_accession_no": prev or None,
                         "reported_offering_amounts": amounts,
                         "source": {"filing_index_url": f"{BASE}/Archives/edgar/data/{pid}/{acc.replace('-', '')}/{acc}-index.htm",
                                    "submission_tsv_end_line": sline, "primary_issuer_tsv_end_line": pline,
                                    "matched_issuer_tsv_end_line": match[1], "offering_tsv_end_line": oline}})
            counts[form] += 1
        except ValueError as exc:
            held.append({"accession_no": acc, "reason": str(exc), "submission_tsv_end_line": sline})
        if len(rows) + len(held) > MAX_OUTPUT:
            raise ValueError("Scope exceeds 5,000 rows; narrow dates or choose a CIK")
    rows.sort(key=lambda r: (r["file_date"], r["accession_no"]))
    return {"schema": "dws-sec-formd-quarterly-extract@1.0", "source_kind": "SEC_QUARTERLY_FLATTENED_TSV",
            "source_url": source_url, "source_zip_sha256": expected_sha256, "source_zip_bytes": len(raw),
            "release_quarter": f"{year}Q{quarter}", "tables": names,
            "scope": {"from_date": a.isoformat(), "to_date": b.isoformat(), "issuer_cik": issuer_cik, "primary_state": primary_state},
            "status": "partial_held_records" if held else "matched_in_supplied_release" if rows else "no_match_in_supplied_release",
            "matched_filings": len(rows), "form_counts": counts, "held_filings": held,
            "limitations": LIMITATIONS, "rows": rows}

def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("local_zip", type=Path)
    p.add_argument("--source-url", required=True)
    p.add_argument("--sha256", required=True)
    p.add_argument("--from-date", required=True)
    p.add_argument("--to-date", required=True)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--cik")
    group.add_argument("--primary-state", choices=sorted(STATES))
    args = p.parse_args(argv)
    try:
        with args.local_zip.open("rb") as f:
            raw = f.read(MAX_ZIP + 1)
        result = extract(raw, args.source_url, args.sha256, args.from_date, args.to_date,
                         issuer_cik=args.cik, primary_state=args.primary_state)
    except (ValueError, OSError, zipfile.BadZipFile, UnicodeError) as exc:
        p.exit(1, f"Extract failed: {exc}\n")
    print(json.dumps(result, sort_keys=True, indent=2, ensure_ascii=False))

if __name__ == "__main__":
    main()
