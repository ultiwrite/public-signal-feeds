import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {parseSecDailyMaster,fetchSecFormDWindow,validateFormDXml,formDArchiveMembership,selectFormDWindowAttempt,readBoundedSecText,projectFormDCursor} from '../src/formd.js'
import worker from '../src/index.js'
const date='2026-12-28', dateRaw=date.replaceAll('-','')
const acc=n=>'0001000000-26-'+String(n).padStart(6,'0')
const f=(n,fd=date,cik='1000000',ft='D')=>({adsh:acc(n),cik,cikCandidates:[cik],fd,ft,fb:'Synthetic org'})
const source=(day,rows)=>'Description: Daily Index of EDGAR Dissemination Feed\nLast Data Received: '+day+'\nCIK|Company Name|Form Type|Date Filed|File Name\n--------------------------------\n'+rows.join('\n')+'\n'
const row=(n,fd=date,cik='1000000',ft='D')=>[cik,'Synthetic org',ft,fd.replaceAll('-',''),'edgar/data/'+cik+'/'+acc(n)+'.txt'].join('|')
const xml=(cik='1000000',ft='D')=>'<edgarSubmission><submissionType>'+ft+'</submissionType><testOrLive>LIVE</testOrLive><primaryIssuer><cik>'+cik+'</cik><entityName>Synthetic org</entityName></primaryIssuer><offeringData><totalOfferingAmount>1000</totalOfferingAmount></offeringData></edgarSubmission>'
const noop=async()=>{}
test('daily index retains actual earlier file dates, duplicate co-issuer candidates, and no false current membership',()=>{
 const d=parseSecDailyMaster(source(date,[row(1),row(1,date,'1000001'),row(2,'2024-10-31','1000000','D/A'),row(3,date,'1000000','10-K')]),date)
 assert.equal(d.filings.length,2);assert.equal(d.formRows,3);assert.equal(d.lateFiledRows,1);assert.equal(d.complete,true)
 assert.deepEqual(d.filings[0].cikCandidates,['1000000','1000001'])
 assert.equal(d.filings[1].fd,'2024-10-31')
 assert.throws(()=>parseSecDailyMaster('<html>partial</html>',date))
 assert.throws(()=>parseSecDailyMaster(source('2026-12-27',[row(1)]),date))
})
test('conflicting dates or form type for same accession are quarantined and preserved as count',()=>{
 const d=parseSecDailyMaster(source(date,[row(1),row(1,date,'1000000','D/A'),row(2,'2026-12-29')]),date)
 assert.equal(d.filings.length,0);assert.deepEqual(d.conflictingAccessions,[acc(1)]);assert.equal(d.invalidRows,1);assert.equal(d.complete,false)
})
test('date-partitioned fallback uses existing root D only, not Atom, exact search totals are provisional',async()=>{
 const calls=[]
 const result=await fetchSecFormDWindow({startdt:'2026-12-28',enddt:'2026-12-30',userAgent:'synthetic',sleepImpl:noop,pageDelayMs:0,
 fetchImpl:async input=>{
  const u=new URL(input);calls.push(u);
  if(u.pathname.endsWith('master.20261228.idx'))return new Response(source('2026-12-28',[row(1),row(2,'2024-01-01')]))
  if(u.pathname.endsWith('master.20261229.idx'))return new Response('denied',{status:403})
  assert.equal(u.hostname,'efts.sec.gov');assert.equal(u.searchParams.get('forms'),'D')
  assert.equal(u.searchParams.get('startdt'),u.searchParams.get('enddt'))
  const day=u.searchParams.get('startdt'), n=day==='2026-12-29'?3:4
  return Response.json({hits:{total:{value:1,relation:'eq'},hits:[{_source:{adsh:acc(n),ciks:['1000000'],form:'D',file_date:day}}]}})
 }})
 assert.equal(result.filings.length,4);assert.equal(result.upstreamTotal,3)
 assert.equal(result.partialIndex,true);assert.equal(result.days[1].masterError,'HTTP 403')
 assert.equal(result.days[0].source,'sec_daily_master');assert.equal(result.days[0].lateFiledAccessions,1)
 assert.equal(result.coverageBasis,'observed_unique_accessions_not_full_window')
 assert.equal(calls.filter(x=>x.pathname.endsWith('master.20261229.idx')).length,1)
 assert(!calls.some(x=>x.pathname.includes('browse-edgar')))
})
test('window page budget bounds retries, invalid/fabricated date hits do not become filings',async()=>{
 let count=0;
 const r=await fetchSecFormDWindow({startdt:'2026-12-29',enddt:'2026-12-30',userAgent:'synthetic',sleepImpl:noop,pageDelayMs:0,maxEftsPages:1,
 fetchImpl:async u=>{
  if(String(u).includes('master.'))return new Response('denied',{status:403})
  count++;const hits=Array.from({length:100},(_,i)=>({_source:{adsh:acc(i),ciks:['1000000'],form:'D',...(i?{file_date:'2026-12-29'}:{})}}))
  return Response.json({hits:{total:{value:250,relation:'eq'},hits}})
 }})
 assert.equal(count,1);assert.equal(r.filings.length,99);assert.equal(r.days[1].source,'deferred_budget')
 assert.equal(r.partialIndex,true)
})
test('archive membership compares exact accession, actual date, form and issuer; old row cannot count',()=>{
 const a=f(1), b=f(2), c=f(3)
 const r=formDArchiveMembership([a,b,c],[{accession_no:a.adsh,cik:a.cik,file_date:a.fd,form_type:a.ft},{accession_no:b.adsh,cik:b.cik,file_date:'2026-12-22',form_type:b.ft},{accession_no:acc(999),cik:a.cik,file_date:a.fd,form_type:a.ft}])
 assert.deepEqual(r.matched,[a.adsh]);assert.deepEqual(r.conflicting,[b.adsh]);assert.deepEqual(r.missing,[c])
})
test('validated XML primary issuer can be one documented co-issuer; HTML, test, wrong type/issuer and truncation rejected',()=>{
 const item={...f(1),cikCandidates:['1000000','1000001']}
 assert.equal(validateFormDXml(xml('1000001'),item).cik,'1000001')
 for(const bad of ['<html>OK</html>',xml('99999'),xml('1000000','D/A'),xml().replace('LIVE','TEST'),xml().slice(0,-10)])assert.equal(validateFormDXml(bad,item),null)
})
test('permanent early failures rotate so later unknown filings are not starved',()=>{
 const filings=Array.from({length:80},(_,i)=>f(i+1))
 const a=selectFormDWindowAttempt(filings,date,date,35)
 const b=selectFormDWindowAttempt(filings,date,date,35,'current_attempt_after='+a.currentAfter)
 assert.equal(a.todo[0].adsh,acc(1));assert.equal(b.todo[0].adsh,acc(36))
 assert.equal(new Set([...a.todo,...b.todo].map(x=>x.adsh)).size,70)
})
test('bounded response reads reject oversized content',async()=>{
 await assert.rejects(readBoundedSecText(new Response('a'.repeat(101)),100),/bounded byte/)
})
function environment(){
 const db=new DatabaseSync(':memory:')
 db.exec(`CREATE TABLE form_d_filings(accession_no TEXT PRIMARY KEY,cik TEXT,file_date TEXT,form_type TEXT,entity_name TEXT,entity_type TEXT,state TEXT,city TEXT,industry_group TEXT,total_offering_usd REAL,total_sold_usd REAL,min_investment_usd REAL,first_sale_date TEXT,lead_related_person TEXT,has_sales_comp INTEGER,edgar_url TEXT,first_observed_utc TEXT,source_sha256 TEXT,r2_key TEXT);
 CREATE TABLE ingestion_cursors(stream TEXT PRIMARY KEY,cursor_date TEXT,cursor_offset INTEGER,upstream_total INTEGER,ingested_total INTEGER,failed_count INTEGER,coverage_pct REAL,last_run_utc TEXT,status TEXT,notes TEXT);
 CREATE TABLE harvest_runs(run_id TEXT PRIMARY KEY,started_at TEXT,finished_at TEXT,source TEXT,records_fetched INTEGER,records_upserted INTEGER,r2_key TEXT,payload_sha256 TEXT,status TEXT,error TEXT);`)
 const objects=new Map()
 const env={HARVEST_SECRET:'synthetic-only',DB:{prepare(sql){const stmt=db.prepare(sql);const bind=(...args)=>({all:async()=>({results:stmt.all(...args)}),first:async()=>stmt.get(...args)??null,run:async()=>({meta:{changes:stmt.run(...args).changes}})});return {...bind(),bind}},async batch(stmts){return Promise.all(stmts.map(s=>s.run()))}},ARCHIVE:{async head(k){return objects.has(k)?{}:null},async get(k){if(!objects.has(k))return null;const b=new TextEncoder().encode(objects.get(k));return {size:b.byteLength,arrayBuffer:async()=>b.buffer}},async put(k,data){objects.set(k,data)}}}
 return {db,objects,env}
}
test('actual Worker harvest retains source dates and conflicts, validates XML, uses exact current membership rather than archive window total',async()=>{
 const {db,objects,env}=environment();const now=new Date();let day
 for(let i=1;i<=7;i++){const d=new Date(now.getTime()-i*86400000);if(d.getUTCDay()>0&&d.getUTCDay()<6){day=d.toISOString().slice(0,10);break}}
 const archivedDate='2024-10-31', today=now.toISOString().slice(0,10)
 const insert=db.prepare("INSERT INTO form_d_filings(accession_no,cik,file_date,form_type,entity_name,source_sha256) VALUES(?,?,?,?,?,?)")
 insert.run(acc(3),'1000000',day,'D','Old archive date','prior')
 insert.run(acc(999),'1000000',day,'D','Unrelated archive row','prior')
 const oldFetch=globalThis.fetch
 globalThis.fetch=async input=>{
  const u=new URL(input)
  if(u.pathname.includes('daily-index')){
   if(u.pathname.includes(day.replaceAll('-','')))return new Response(source(day,[row(1,day),row(2,day),row(3,archivedDate)]))
   return new Response('no daily data',{status:404})
  }
  if(u.hostname==='efts.sec.gov')return Response.json({hits:{total:{value:0,relation:'eq'},hits:[]}})
  if(u.pathname.includes(acc(1).replaceAll('-','')))return new Response(xml())
  if(u.pathname.includes(acc(2).replaceAll('-','')))return new Response('<html>not XML</html>')
  assert.fail('unexpected source '+u.pathname)
 }
 try{
  const resp=await worker.fetch(new Request('https://signals.estcheck.com/api/harvest?source=formd',{method:'POST',headers:{authorization:'Bearer synthetic-only'}}),env)
  const result=(await resp.json()).results.formd;assert.equal(result.ok,true,result.error)
  assert.equal(result.parsed_new,1);assert.equal(result.failed,1);assert.equal(result.upstream_total,2);assert.equal(result.window_db_total,1);assert.equal(result.remaining,1)
  assert.equal(result.archive_conflicts,1);assert.equal(db.prepare('SELECT file_date FROM form_d_filings WHERE accession_no=?').get(acc(3)).file_date,day)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM form_d_filings').get().n,3)
  const cursor=db.prepare('SELECT * FROM ingestion_cursors').get();assert.equal(cursor.status,'partial');assert.equal(cursor.coverage_pct,50);assert.match(cursor.notes,/late_archive_conflicts=1/)
  const receipt=JSON.parse([...objects.values()][0]);assert.equal(receipt.observed_archive_conflicts[0].accession_no,acc(3));assert.equal(receipt.filings.find(f=>f.adsh===acc(3)).fd,archivedDate);assert.equal(receipt.upstream_total,2)
 }finally{globalThis.fetch=oldFetch;db.close()}
})

test('SEC retry-after deferral stops subsequent acquisitions, does not switch sources to evade rate limit',async()=>{
 const calls=[]
 const r=await fetchSecFormDWindow({startdt:'2026-12-28',enddt:'2026-12-30',userAgent:'synthetic',sleepImpl:noop,pageDelayMs:0,
 fetchImpl:async input=>{
  const u=new URL(input);calls.push(u);
  if(u.pathname.endsWith('master.20261228.idx'))return new Response(source('2026-12-28',[row(1)]))
  if(u.pathname.endsWith('master.20261229.idx'))return new Response('rate limit',{status:429,headers:{'retry-after':'60'}})
  assert.fail('rate limit must stop provider calls')
 }})
 assert.equal(calls.length,2);assert.equal(r.rateLimited,true);assert.equal(r.filings.length,1)
 assert.equal(r.days[2].source,'deferred_rate_limit');assert.equal(r.partialIndex,true)
})
test('machine-readable coverage discloses discovered-only denominator even at 100 percent',()=>{
 const projected=projectFormDCursor({stream:'sec_form_d',status:'partial',coverage_pct:100,notes:'mode=x, coverage_basis=observed_unique_accessions_not_full_window, matched=20'})
 assert.equal(projected.coverage_of_discovered_only,true);assert.equal(projected.full_window_coverage_established,false)
 assert.equal(projectFormDCursor({stream:'sec_form_d',status:'complete',coverage_pct:100,notes:'legacy'}).full_window_coverage_established,false)
})

test('canonical scheduled harvest carries expired missing candidates from exact prior receipt and preserves current denominator',async()=>{
 const {db,objects,env}=environment();const now=new Date(), stamp=new Date(now-6*3600000).toISOString()
 const priorDay=stamp.slice(0,10), start=new Date(now-7*86400000).toISOString().slice(0,10)
 const expired=new Date(now-8*86400000).toISOString().slice(0,10)
 const represented=f(80,expired), other=f(81,expired)
 const snapshot={schema:'formd-window-membership@2',captured_utc:stamp,startdt:expired,enddt:priorDay,unique_adsh:2,filings:[represented,other],source_conflicting_accessions:[]}
 const body=JSON.stringify(snapshot), hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body))),b=>b.toString(16).padStart(2,'0')).join('')
 const key='form-d-index/'+priorDay+'/'+hash+'.json';objects.set(key,body)
 db.prepare("INSERT INTO harvest_runs VALUES (?,?,?,'sec_form_d_complete',2,0,?,?,'ok',NULL)").run('prev',stamp,stamp,key,hash)
 const oldFetch=globalThis.fetch;let xmlCalls=0
 globalThis.fetch=async input=>{
   const u=new URL(input)
   if(u.pathname.includes('daily-index'))return new Response('no daily data',{status:404})
   if(u.hostname==='efts.sec.gov')return Response.json({hits:{total:{value:0,relation:'eq'},hits:[]}})
   if(u.pathname.endsWith('primary_doc.xml')){xmlCalls++;return new Response(xml())}
   assert.fail('unexpected upstream')
 }
 try{
   const r=await worker.fetch(new Request('https://signals.estcheck.com/api/harvest?source=formd',{method:'POST',headers:{authorization:'Bearer synthetic-only'}}),env)
   const result=(await r.json()).results.formd;assert.equal(result.ok,true,result.error)
   assert.equal(result.upstream_total,0);assert.equal(result.parsed_new,2);assert.equal(result.recovery_completed,2);assert.equal(result.recovery_pending,0);assert.equal(xmlCalls,2)
   const receipt=JSON.parse([...objects.values()].at(-1));assert.equal(receipt.upstream_total,0);assert.equal(receipt.filings.length,0);assert.equal(receipt.recovery_candidates.length,2);assert.equal(receipt.recovery_candidates[0].index_receipt_sha256,hash)
   assert.equal(db.prepare('SELECT COUNT(*) n FROM form_d_filings WHERE file_date=?').get(expired).n,2)
 }finally{globalThis.fetch=oldFetch;db.close()}
})
