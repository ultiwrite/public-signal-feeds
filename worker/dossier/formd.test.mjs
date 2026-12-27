import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchSecFormDIndex,
  normalizeEftsFormDHits,
  parseEdgarAtomFormD,
  parseFormDPrimaryXml,
} from "../src/formd.js";

const noopSleep = async () => {};

test("normalizeEftsFormDHits preserves both Form D and D/A, deduplicates by adsh, and orders newest-first", () => {
  const rows = normalizeEftsFormDHits(
    [
      { _source: { adsh: "0001000001-26-000001", ciks: ["0001000001"], file_date: "2026-12-22", form: "D", display_names: ["Alpha Fund LP"] } },
      { _source: { adsh: "0001000002-26-000002", ciks: ["0001000002"], file_date: "2026-12-23", form: "D/A", display_names: ["Beta Ventures LLC"] } },
      { _source: { adsh: "0001000001-26-000001", ciks: ["0001000001"], file_date: "2026-12-22", form: "D", display_names: ["Alpha Fund LP Duplicate"] } },
      { _source: { adsh: "0001000003-26-000003", ciks: ["0001000003"], file_date: "2026-12-23", form: "10-K", display_names: ["Unrelated Non-D Filing"] } },
    ],
    "2026-12-23",
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].adsh, "0001000002-26-000002");
  assert.equal(rows[0].ft, "D/A");
  assert.equal(rows[0].cik, "1000002");
  assert.equal(rows[1].adsh, "0001000001-26-000001");
  assert.equal(rows[1].ft, "D");
});

test("fetchSecFormDIndex queries only forms=D (never broken forms=D/A) and captures both D and D/A with retry", async () => {
  const requestedUrls = [];
  let calls = 0;
  const fakeFetch = async (url) => {
    requestedUrls.push(String(url));
    calls += 1;
    // Simulate transient HTTP 500 on first attempt of page 0, then HTTP 200
    if (calls === 1) {
      return new Response("server error", { status: 500 });
    }
    return new Response(
      JSON.stringify({
        hits: {
          total: { value: 2 },
          hits: [
            { _source: { adsh: "0002171684-26-000007", ciks: ["0002171684"], file_date: "2026-12-23", form: "D", display_names: ["BindNow PF Holdco LLC"] } },
            { _source: { adsh: "0002081063-26-000002", ciks: ["0002081063"], file_date: "2026-12-23", form: "D/A", display_names: ["CI Mobility 03 LLC"] } },
          ],
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const res = await fetchSecFormDIndex({
    startdt: "2026-12-16",
    enddt: "2026-12-23",
    userAgent: "Test-UA",
    fetchImpl: fakeFetch,
    sleepImpl: noopSleep,
    pageDelayMs: 0,
  });

  assert.equal(requestedUrls.every((u) => u.includes("forms=D&") && !u.includes("D%2FA") && !u.includes("D/A")), true);
  assert.equal(res.sourceMode, "sec_efts_root_d");
  assert.equal(res.partialIndex, false);
  assert.equal(res.filings.length, 2);
  assert.deepEqual(
    res.filings.map((f) => f.ft).sort(),
    ["D", "D/A"],
  );
});

test("fetchSecFormDIndex preserves earlier pages when a later EFTS page returns persistent HTTP 500", async () => {
  const page0Hits = Array.from({ length: 100 }, (_, i) => ({
    _source: {
      adsh: `0002000000-26-${String(i + 1).padStart(6, "0")}`,
      ciks: [String(2000000 + i)],
      file_date: "2026-12-23",
      form: i % 5 === 0 ? "D/A" : "D",
      display_names: [`Issuer ${i}`],
    },
  }));
  const fakeFetch = async (url) => {
    if (String(url).includes("from=0")) {
      return new Response(JSON.stringify({ hits: { total: { value: 250 }, hits: page0Hits } }), { status: 200 });
    }
    return new Response("upstream 500", { status: 500 });
  };

  const res = await fetchSecFormDIndex({
    startdt: "2026-12-16",
    enddt: "2026-12-23",
    userAgent: "Test-UA",
    fetchImpl: fakeFetch,
    sleepImpl: noopSleep,
    pageDelayMs: 0,
    maxPages: 3,
  });

  assert.equal(res.sourceMode, "sec_efts_partial");
  assert.equal(res.partialIndex, true);
  assert.equal(res.filings.length, 100);
  assert.match(res.indexWarning || "", /HTTP 500 at from=100/);
});

test("fetchSecFormDIndex falls back to SEC EDGAR Atom feed when EFTS page 0 fails and filters out DEF 14A", async () => {
  const atomXml = `<?xml version="1.0" encoding="ISO-8859-1" ?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>DEF 14A - GRIFFON CORP (0000050725) (Filer)</title>
      <link rel="alternate" type="text/html" href="https://www.sec.gov/Archives/edgar/data/50725/000093041326003702/0000930413-26-003702-index.htm"/>
      <summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-12-23 &lt;b&gt;AccNo:&lt;/b&gt; 0000930413-26-003702</summary>
      <category scheme="https://www.sec.gov/" label="form type" term="DEF 14A"/>
      <id>urn:tag:sec.gov,2008:accession-number=0000930413-26-003702</id>
    </entry>
    <entry>
      <title>D - BindNow PF Holdco LLC (0002171684) (Filer)</title>
      <link rel="alternate" type="text/html" href="https://www.sec.gov/Archives/edgar/data/2171684/000217168426000007/0002171684-26-000007-index.htm"/>
      <summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-12-23 &lt;b&gt;AccNo:&lt;/b&gt; 0002171684-26-000007</summary>
      <category scheme="https://www.sec.gov/" label="form type" term="D"/>
      <id>urn:tag:sec.gov,2008:accession-number=0002171684-26-000007</id>
    </entry>
    <entry>
      <title>D/A - Harbor Ridge Capital LP (0002171999) (Filer)</title>
      <link rel="alternate" type="text/html" href="https://www.sec.gov/Archives/edgar/data/2171999/000217199926000002/0002171999-26-000002-index.htm"/>
      <summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-12-22 &lt;b&gt;AccNo:&lt;/b&gt; 0002171999-26-000002</summary>
      <category scheme="https://www.sec.gov/" label="form type" term="D/A"/>
      <id>urn:tag:sec.gov,2008:accession-number=0002171999-26-000002</id>
    </entry>
  </feed>`;

  const fakeFetch = async (url) => {
    if (String(url).includes("efts.sec.gov")) {
      return new Response("EFTS unavailable", { status: 500 });
    }
    return new Response(atomXml, { status: 200, headers: { "content-type": "application/atom+xml" } });
  };

  const res = await fetchSecFormDIndex({
    startdt: "2026-12-16",
    enddt: "2026-12-23",
    userAgent: "Test-UA",
    fetchImpl: fakeFetch,
    sleepImpl: noopSleep,
    pageDelayMs: 0,
  });

  assert.equal(res.sourceMode, "edgar_atom_fallback");
  assert.equal(res.filings.length, 2);
  assert.equal(res.filings[0].ft, "D");
  assert.equal(res.filings[0].adsh, "0002171684-26-000007");
  assert.equal(res.filings[1].ft, "D/A");
  assert.equal(res.filings[1].fb, "Harbor Ridge Capital LP");
  assert.equal(parseEdgarAtomFormD(atomXml, "2026-12-23").length, 2);
});

test("parseFormDPrimaryXml extracts offering metadata and decodes XML entities", () => {
  const xml = `<edgarSubmission>
    <primaryIssuer>
      <entityName>Northstar &amp; Harbor Partners LP</entityName>
      <entityType>Limited Partnership</entityType>
      <issuerAddress><city>Austin</city><stateOrCountryDescription>TEXAS</stateOrCountryDescription></issuerAddress>
    </primaryIssuer>
    <relatedPersonsList><relatedPersonInfo><relatedPersonName><firstName>Jane</firstName><lastName>O&apos;Connor</lastName></relatedPersonName></relatedPersonInfo></relatedPersonsList>
    <offeringData>
      <industryGroup><industryGroupType>Pooled Investment Fund</industryGroupType></industryGroup>
      <typeOfFiling><dateOfFirstSale><value>2026-12-20</value></dateOfFirstSale></typeOfFiling>
      <offeringSalesAmounts><totalOfferingAmount>12500000</totalOfferingAmount><totalAmountSold>4200000</totalAmountSold></offeringSalesAmounts>
      <minimumInvestmentAccepted>250000</minimumInvestmentAccepted>
      <salesCompensationList><recipient><recipientName>Placement Agent LLC</recipientName></recipient></salesCompensationList>
    </offeringData>
  </edgarSubmission>`;

  const parsed = parseFormDPrimaryXml(xml, "Fallback");
  assert.equal(parsed.entityName, "Northstar & Harbor Partners LP");
  assert.equal(parsed.state, "TEXAS");
  assert.equal(parsed.city, "Austin");
  assert.equal(parsed.totalOfferingUsd, 12500000);
  assert.equal(parsed.totalSoldUsd, 4200000);
  assert.equal(parsed.minInvestmentUsd, 250000);
  assert.equal(parsed.firstSaleDate, "2026-12-20");
  assert.equal(parsed.leadRelatedPerson, "Jane O'Connor");
  assert.equal(parsed.hasSalesComp, 1);
});

// Bounded rolling-window coverage regression cases. No live provider calls.
const hits=(n,offset=0)=>Array.from({length:n},(_,i)=>({_source:{adsh:'0001000000-26-'+String(offset+i+1).padStart(6,'0'),ciks:['1000000'],file_date:'2026-12-23',form:i%2?'D':'D/A',display_names:['Synthetic issuer']}}));
const response=(h,total)=>new Response(JSON.stringify({hits:{total,hits:h}}))
async function execute(handler,maxPages=2){
 let calls=0,atom=0;
 try{
   const result=await fetchSecFormDIndex({startdt:'2026-12-16',enddt:'2026-12-23',userAgent:'Test synthetic',sleepImpl:async()=>{},pageDelayMs:0,maxPages,fetchImpl:async url=>{
     calls++; if(!url.includes('efts.sec.gov')){atom++;return new Response('should not request Atom',{status:500})}
     return handler(Number(new URL(url).searchParams.get('from')))
   }})
   return {result,calls,atom}
 }catch(e){return {error:e.message,calls,atom}}
}
const scenarios=[
 ['page cap',f=>response(hits(100,f),{value:250,relation:'eq'}),1,x=>x.result?.partialIndex===true && x.result.filings.length===100 && /page cap/.test(x.result.indexWarning)],
 ['short page',()=>response(hits(2),{value:10,relation:'eq'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===2],
 ['duplicate match',()=>response([hits(1)[0],hits(1)[0]],{value:2,relation:'eq'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===1],
 ['missing total',()=>response(hits(2),undefined),2,x=>x.result?.partialIndex===true && x.result.filings.length===2],
 ['lower bound',()=>response(hits(2),{value:2,relation:'gte'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===2],
 ['malformed second page',offset=>offset?new Response('<html>bad</html>'):response(hits(100),{value:250,relation:'eq'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===100 && x.atom===0],
 ['missing hits second page',offset=>offset?new Response(JSON.stringify({hits:{total:{value:250}}})):response(hits(100),{value:250,relation:'eq'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===100],
 ['changed total',offset=>offset?response(hits(1,100),{value:101,relation:'eq'}):response(hits(100),{value:150,relation:'eq'}),2,x=>x.result?.partialIndex===true && x.result.filings.length===101],
 ['valid empty',()=>response([],{value:0,relation:'eq'}),2,x=>x.result?.partialIndex===false && x.result.filings.length===0 && x.atom===0],
 ['exact complete',()=>response(hits(2),{value:2,relation:'eq'}),2,x=>x.result?.partialIndex===false && x.result.filings.length===2 && x.atom===0],
];
for(const [label,handler,maxPages,predicate] of scenarios) {
  test("Form D index coverage: "+label, async () => {
    const outcome=await execute(handler,maxPages)
    assert.ok(predicate(outcome),label)
  })
}
test("observed 930-hit window and default six-page cap cannot claim complete coverage", async () => {
  const outcome=await execute(offset=>response(hits(100,offset),{value:930,relation:'eq'}),6)
  assert.equal(outcome.calls,6)
  assert.equal(outcome.result.filings.length,600)
  assert.equal(outcome.result.upstreamTotal,930)
  assert.equal(outcome.result.partialIndex,true)
})
