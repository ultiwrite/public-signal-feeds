import crypto from "node:crypto";

const SEC_UA = "DWS-Public-Signals-Apify/1.0 (dennisl@dwsoffshorepartners.com)";

function ymdIso(daysAgo = 0) {
  return new Date(Date.now() - daysAgo * 86400_000).toISOString().slice(0, 10);
}

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim() : null;
}

function xmlDecode(s) {
  if (!s) return null;
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'");
}

function xmlNum(xml, tag) {
  const raw = xmlTag(xml, tag);
  if (!raw) return null;
  const n = Number(raw.replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runFormDExtract(input = {}) {
  const lookbackDays = Math.min(Math.max(Number(input.lookbackDays) || 2, 1), 30);
  const stateFilter = String(input.stateFilter || "").trim().toUpperCase();
  const industryFilter = String(input.industryFilter || "").trim().toUpperCase();
  const minOfferingUsd = Math.max(Number(input.minOfferingUsd) || 0, 0);
  const maxFilings = Math.min(Math.max(Number(input.maxFilings) || 50, 1), 500);

  const startdt = ymdIso(lookbackDays);
  const enddt = ymdIso(0);
  const idxUrl = `https://efts.sec.gov/LATEST/search-index?forms=D,D/A&dateRange=custom&startdt=${startdt}&enddt=${enddt}`;
  const res = await fetch(idxUrl, { headers: { "user-agent": SEC_UA, accept: "application/json" } });
  if (!res.ok) throw new Error(`SEC EFTS HTTP ${res.status}`);
  const data = await res.json();
  const hits = data?.hits?.hits || [];

  const out = [];
  for (const h of hits) {
    if (out.length >= maxFilings) break;
    const src = h._source || {};
    const adsh = src.adsh;
    const ciks = src.ciks || [];
    if (!adsh || !ciks.length) continue;
    const cik = String(Number(ciks[0]));
    const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${cik}/${adsh.replace(/-/g, "")}/primary_doc.xml`;

    // Respect SEC fair-access rate limit (<10 req/sec)
    await sleep(140);
    const xr = await fetch(xmlUrl, { headers: { "user-agent": SEC_UA, accept: "application/xml,text/xml" } });
    if (!xr.ok) continue;
    const xml = await xr.text();

    const state = xmlDecode(xmlTag(xml, "stateOrCountryDescription")) || xmlDecode(xmlTag(xml, "stateOrCountry")) || null;
    const industry = xmlDecode(xmlTag(xml, "industryGroupType")) || "Other";
    const totalOffering = xmlNum(xml, "totalOfferingAmount");

    if (stateFilter && !(state || "").toUpperCase().includes(stateFilter)) continue;
    if (industryFilter && !industry.toUpperCase().includes(industryFilter)) continue;
    if (minOfferingUsd > 0 && (totalOffering === null || totalOffering < minOfferingUsd)) continue;

    const rel = xmlTag(xml, "relatedPersonInfo");
    const leadPerson = rel
      ? `${xmlDecode(xmlTag(rel, "firstName")) || ""} ${xmlDecode(xmlTag(rel, "lastName")) || ""}`.trim() || null
      : null;
    const fsRaw = xmlTag(xml, "dateOfFirstSale");
    const firstSale = fsRaw ? xmlTag(fsRaw, "value") || fsRaw : null;

    out.push({
      accession_no: adsh,
      cik,
      file_date: src.file_date || enddt,
      form_type: src.form || "D",
      entity_name: xmlDecode(xmlTag(xml, "entityName")) || src.display_names?.[0] || "Unknown",
      entity_type: xmlDecode(xmlTag(xml, "entityType")),
      state,
      city: xmlDecode(xmlTag(xml, "city")),
      industry_group: industry,
      total_offering_usd: totalOffering,
      total_sold_usd: xmlNum(xml, "totalAmountSold"),
      min_investment_usd: xmlNum(xml, "minimumInvestmentAccepted"),
      first_sale_date: firstSale && /^\d{4}-\d{2}-\d{2}$/.test(firstSale) ? firstSale : null,
      lead_related_person: leadPerson,
      has_sales_compensation: /<recipientName>/.test(xml),
      edgar_xml_url: xmlUrl,
      xml_sha256: crypto.createHash("sha256").update(xml).digest("hex"),
      observed_utc: new Date().toISOString(),
    });
  }
  return out;
}

async function main() {
  if (process.env.LOCAL_TEST === "1") {
    const rows = await runFormDExtract({ lookbackDays: 2, maxFilings: 6 });
    console.log(JSON.stringify({ ok: true, count: rows.length, sample: rows.slice(0, 3) }, null, 2));
    return;
  }
  const { Actor } = await import("apify");
  await Actor.init();
  const input = (await Actor.getInput()) || {};
  const rows = await runFormDExtract(input);
  for (const row of rows) {
    // Pay-Per-Event billing hook ('form-d-filing-parsed' configured at $0.02/filing in Apify Console)
    await Actor.pushData(row, "form-d-filing-parsed");
  }
  await Actor.exit();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
