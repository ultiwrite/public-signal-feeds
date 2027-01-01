import csv
import importlib.util
import io
import pathlib
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("quarterly", pathlib.Path(__file__).with_name("formd-quarterly.py"))
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)
A = "0000000123-26-000001"
B = "0000000123-26-000002"
URL = "https://www.sec.gov/files/datastandardsinnovation/data/form-d-data-sets/2026q3_d.zip"

def corpus(change=lambda _: None):
    tables = {
        "FORMDSUBMISSION": [
            dict(ACCESSIONNUMBER=A, FILING_DATE="01-JUL-2026", SUBMISSIONTYPE="D", TESTORLIVE="LIVE"),
            dict(ACCESSIONNUMBER=B, FILING_DATE="02-JUL-2026", SUBMISSIONTYPE="D/A", TESTORLIVE="LIVE"),
        ],
        "ISSUERS": [
            dict(ACCESSIONNUMBER=A, IS_PRIMARYISSUER_FLAG="YES", CIK="000123", ENTITYNAME="Example LLC", STATEORCOUNTRY="CA", ENTITYTYPE="Limited Liability Company", STREET1="OMIT-ME", ISSUERPHONENUMBER="OMIT-ME"),
            dict(ACCESSIONNUMBER=A, IS_PRIMARYISSUER_FLAG="NO", CIK="124", ENTITYNAME="Co-issuer LLC", STATEORCOUNTRY="TX", ENTITYTYPE="Limited Liability Company", STREET1="OMIT-ME", ISSUERPHONENUMBER="OMIT-ME"),
            dict(ACCESSIONNUMBER=B, IS_PRIMARYISSUER_FLAG="YES", CIK="123", ENTITYNAME="Example LLC", STATEORCOUNTRY="CA", ENTITYTYPE="Limited Liability Company", STREET1="OMIT-ME", ISSUERPHONENUMBER="OMIT-ME"),
        ],
        "OFFERING": [
            dict(ACCESSIONNUMBER=A, INDUSTRYGROUPTYPE="Other", ISAMENDMENT="false", PREVIOUSACCESSIONNUMBER="", TOTALOFFERINGAMOUNT="Indefinite", TOTALAMOUNTSOLD="0", MINIMUMINVESTMENTACCEPTED="100", TOTALREMAINING="Indefinite"),
            dict(ACCESSIONNUMBER=B, INDUSTRYGROUPTYPE="Other", ISAMENDMENT="true", PREVIOUSACCESSIONNUMBER=A, TOTALOFFERINGAMOUNT="1000", TOTALAMOUNTSOLD="500", MINIMUMINVESTMENTACCEPTED="100", TOTALREMAINING="500"),
        ],
    }
    change(tables)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, rows in tables.items():
            buf = io.StringIO(newline="")
            cols = sorted(set().union(q.FIELDS[name], *(r.keys() for r in rows)))
            w = csv.DictWriter(buf, cols, delimiter="\t")
            w.writeheader()
            w.writerows(rows)
            z.writestr("2026Q3_d/" + name + ".tsv", buf.getvalue())
        z.writestr("2026Q3_d/RELATEDPERSONS.tsv", "OMIT-ME")
    return out.getvalue()

def run(raw=None, **kw):
    raw = raw if raw is not None else corpus()
    args = dict(source_url=URL, expected_sha256=q.digest(raw), from_date="2026-07-01", to_date="2026-09-30", issuer_cik="000123")
    args.update(kw)
    return q.extract(raw, **args)

class QuarterlyTests(unittest.TestCase):
    def test_primary_and_amendment_distinct(self):
        d = run()
        self.assertEqual(d["form_counts"], {"D": 1, "D/A": 1})
        self.assertEqual(d["rows"][1]["previous_accession_no"], A)
        self.assertEqual(d["rows"][0]["issuer_count"], 2)
        self.assertNotIn("OMIT-ME", str(d))
        self.assertEqual(d["source_kind"], "SEC_QUARTERLY_FLATTENED_TSV")

    def test_coissuer_is_not_primary_or_separate_offering(self):
        d = run(issuer_cik="124")
        self.assertEqual(d["matched_filings"], 1)
        self.assertEqual(d["rows"][0]["scope_match"], {"cik": "124", "role": "co_issuer"})
        self.assertEqual(d["rows"][0]["primary_issuer"]["cik"], "123")

    def test_state_primary_only(self):
        self.assertEqual(run(issuer_cik=None, primary_state="TX")["status"], "no_match_in_supplied_release")
        self.assertEqual(run(issuer_cik=None, primary_state="CA")["matched_filings"], 2)

    def test_zero_indefinite_distinct(self):
        a = run()["rows"][0]["reported_offering_amounts"]
        self.assertEqual(a["totalamountsold"], {"value_usd": "0", "state": "reported"})
        self.assertEqual(a["totalofferingamount"], {"value_usd": None, "state": "reported_indefinite"})

    def test_hash_and_host_rejection(self):
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            run(expected_sha256="0" * 64)
        with self.assertRaisesRegex(ValueError, "official SEC"):
            run(source_url=URL.replace("www.sec.gov", "www.sec.gov.example.net"))

    def test_scope_bounds_and_exactly_one(self):
        with self.assertRaisesRegex(ValueError, "inside one"):
            run(from_date="2026-06-30")
        with self.assertRaisesRegex(ValueError, "exactly one"):
            run(primary_state="CA")
        self.assertEqual(run(to_date="2026-07-01")["matched_filings"], 1)

    def test_unmatched_table_fails(self):
        with self.assertRaisesRegex(ValueError, "unmatched"):
            run(corpus(lambda t: t["OFFERING"].pop()))

    def test_duplicate_accession_fails(self):
        with self.assertRaisesRegex(ValueError, "Duplicate submission"):
            run(corpus(lambda t: t["FORMDSUBMISSION"].append(t["FORMDSUBMISSION"][0])))

    def test_primary_missing_fails_before_state_scope(self):
        raw = corpus(lambda t: t["ISSUERS"][0].update(IS_PRIMARYISSUER_FLAG="NO"))
        with self.assertRaisesRegex(ValueError, "Ambiguous primary"):
            run(raw, issuer_cik=None, primary_state="TX")

    def test_duplicate_issuer_fails(self):
        with self.assertRaisesRegex(ValueError, "Duplicate issuer"):
            run(corpus(lambda t: t["ISSUERS"][1].update(CIK="123")))

    def test_malformed_amendment_held(self):
        result = run(corpus(lambda t: t["OFFERING"][1].update(PREVIOUSACCESSIONNUMBER="invalid")))
        self.assertEqual(result["status"], "partial_held_records")
        self.assertEqual(result["held_filings"][0]["accession_no"], B)
        self.assertEqual(result["matched_filings"], 1)

    def test_malformed_numeric_held(self):
        result = run(corpus(lambda t: t["OFFERING"][0].update(TOTALAMOUNTSOLD="NaN")))
        self.assertEqual(result["status"], "partial_held_records")
        self.assertEqual(result["held_filings"][0]["accession_no"], A)

    def test_output_limit_refuses_truncation(self):
        old = q.MAX_OUTPUT
        q.MAX_OUTPUT = 1
        try:
            with self.assertRaisesRegex(ValueError, "Scope exceeds"):
                run()
        finally:
            q.MAX_OUTPUT = old

if __name__ == "__main__":
    unittest.main()
