import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import worker from '../src/index.js'
import {authoritativeCount,bmcArchiveKey,bmcSourceProjection,bmcSnapshotOffset,buildBmcSnapshotPlan,measureBmcSnapshot,BMC_SNAPSHOT_LIMIT} from '../src/bmcCoverage.js'
const date='20990101'
const row=(n,extras={})=>({usdot_number:String(100000+n),policy_no:'SYNTHETIC-'+n,cancl_effective_date:date,
  insurance_company_name:'Synthetic insurer',docket_number:'MC-'+n,effective_date:'20261201',max_cov_amount:'750000',...extras})
const key=r=>bmcArchiveKey(r,'20261230')
const known=r=>({cancel_key:key(r),last_seen_utc:'2026-12-29T00:00:00Z',...bmcSourceProjection(r)})
const plan=(rows,knownRows=[],opts={})=>buildBmcSnapshotPlan({rows,before:rows.length,after:rows.length,offset:0,knownRows,todayC:'20261230',batchLimit:250,...opts})

test('count must be an authoritative valid result, never malformed zero',()=>{
 assert.equal(authoritativeCount([{count:'0'}]),0)
 for(const c of [[],[{}],[{count:'-1'}],[{count:'1.5'}],[{count:'9999999999999999999999999'}]])assert.throws(()=>authoritativeCount(c))
 assert.equal(measureBmcSnapshot(plan([]),[]).status,'complete')
})
test('missing-first selection reaches tail across midnight without resetting to already archived rows',()=>{
 const rows=Array.from({length:950},(_,i)=>row(i)), existing=rows.slice(0,500).map(known)
 const first=plan(rows,existing)
 assert.equal(first.missingBefore,450);assert.equal(first.selected[0].key,key(rows[500]))
 assert(first.selected.every(x=>!existing.some(k=>k.cancel_key===x.key)))
 const current=existing.concat(first.selected.map(x=>known(x.row)))
 const second=plan([row(951),...rows.slice(25)],current,{todayC:'20261231'})
 assert.equal(second.selected[0].key,key(row(951)))
 const third=measureBmcSnapshot(second,current.concat(second.selected.map(x=>known(x.row))))
 assert.equal(third.missing,0);assert.equal(third.status,'complete')
})
test('raw duplicates and conflicting normalized keys remain distinct and cannot authorize complete coverage',()=>{
 const a=row(1),b=row(2),c={...b,insurance_company_name:'Different synthetic insurer'}
 const p=plan([a,a,b,c,row(3,{policy_no:''})])
 assert.equal(p.exactDuplicateRows,1);assert.equal(p.collisionKeys.length,1);assert.equal(p.invalidRows,1)
 assert.deepEqual(p.selected.map(x=>x.key),[key(a)])
 assert.equal(p.rows.length,5)
 const measured=measureBmcSnapshot(p,[known(a),known(b)])
 assert.equal(measured.matching,1);assert.equal(measured.rawTotal,5);assert.equal(measured.missing,0);assert.equal(measured.status,'partial')
 assert.match(measured.notes,/conflicting_keys=1/)
})
test('previous archive keys are not membership in the current authoritative source population',()=>{
 const a=row(1),b=row(2),r=measureBmcSnapshot(plan([a,b],[known(row(99)),known(a)],[/* none */]),[known(row(99)),known(a)])
 assert.equal(r.matching,1);assert.equal(r.missing,1);assert.equal(r.rawTotal,2)
})
test('source beyond cap or inconsistent count never claims complete; partition cursor persists until missing rows drained',()=>{
 const rows=[row(1),row(2)]
 let p=plan(rows,[],{before:BMC_SNAPSHOT_LIMIT+100,after:BMC_SNAPSHOT_LIMIT+101,offset:5000,batchLimit:1})
 assert.equal(measureBmcSnapshot(p,[known(row(1))]).nextOffset,5000)
 let r=measureBmcSnapshot(p,[known(row(1)),known(row(2))]);assert.equal(r.status,'partial');assert.equal(r.nextOffset,5002)
 assert.equal(bmcSnapshotOffset(5101,{cursor_offset:5002,notes:'mode=bounded_partition, rest'}),5002)
 assert.equal(bmcSnapshotOffset(3000,{cursor_offset:5002,notes:'mode=bounded_partition, rest'}),0)
 assert.equal(bmcSnapshotOffset(5101,{cursor_offset:1000,notes:'offset=1000/5101'}),0)
 p=plan(rows,rows.map(known),{after:null});assert.equal(measureBmcSnapshot(p,rows.map(known)).status,'partial')
 p=plan(rows,rows.map(known),{after:3});assert.equal(measureBmcSnapshot(p,rows.map(known)).status,'partial')
})
test('malformed or past dates and blank policy are not normalized into reliable keys',()=>{
 for(const r of [row(1,{cancl_effective_date:'20261301'}),row(2,{cancl_effective_date:'20261229'}),row(3,{policy_no:''}),row(4,{usdot_number:'A123'})])
   assert.equal(bmcArchiveKey(r,'20261230'),null)
})
function environment(){
 const db=new DatabaseSync(':memory:');db.exec(`
 CREATE TABLE motus_pending_cancellations(cancel_key TEXT PRIMARY KEY,usdot_number TEXT,docket_number TEXT,legal_name TEXT,phy_city TEXT,phy_state TEXT,phy_zip TEXT,power_units INTEGER,add_date TEXT,hm_ind TEXT,ins_form_code TEXT,ins_type_desc TEXT,policy_no TEXT,insurance_company_name TEXT,max_cov_amount REAL,effective_date TEXT,cancl_effective_date TEXT,first_observed_utc TEXT,last_seen_utc TEXT,source_sha256 TEXT,r2_key TEXT);
 CREATE TABLE ingestion_cursors(stream TEXT PRIMARY KEY,cursor_date TEXT,cursor_offset INTEGER,upstream_total INTEGER,ingested_total INTEGER,failed_count INTEGER,coverage_pct REAL,last_run_utc TEXT,status TEXT,notes TEXT);
 CREATE TABLE harvest_runs(run_id TEXT PRIMARY KEY,started_at TEXT,finished_at TEXT,source TEXT,records_fetched INTEGER,records_upserted INTEGER,r2_key TEXT,payload_sha256 TEXT,status TEXT,error TEXT);
 `)
 const objects=new Map()
 const env={HARVEST_SECRET:'synthetic-only',DB:{prepare(sql){
   const stmt=db.prepare(sql)
   const bind=(...args)=>({all:async()=>({results:stmt.all(...args)}),first:async()=>stmt.get(...args)??null,run:async()=>({meta:{changes:stmt.run(...args).changes}})})
   return {...bind(),bind}
 },async batch(stmts){const out=[];for(const s of stmts)out.push(await s.run());return out}},
 ARCHIVE:{async head(key){return objects.has(key)?{}:null},async put(key,data){objects.set(key,data)}}}
 return {db,objects,env}
}
const request=()=>new Request('https://signals.estcheck.com/api/harvest?source=bmc35',{method:'POST',headers:{authorization:'Bearer synthetic-only'}})
test('actual Worker route archives bounded full source, drains missing keys, preserves earlier rows and raw collision variants',async()=>{
 const {db,objects,env}=environment(), oldFetch=globalThis.fetch
 const seed=Array.from({length:650},(_,i)=>row(i)), dup={...seed[649],insurance_company_name:'Conflicting insurer'}
 let rows=[...seed,dup], calls=[]
 // Seed an earlier historical row that is still in the pending date window but no longer in today's upstream.
 db.prepare("INSERT INTO motus_pending_cancellations(cancel_key,usdot_number,policy_no,cancl_effective_date,first_observed_utc,last_seen_utc,source_sha256,r2_key) VALUES(?,?,?,?,?,?,?,?)").run(key(row(9999)),"999999","OLD","2099-01-01","2026-12-10","2026-12-10","old-hash","old-r2-key")
 globalThis.fetch=async input=>{
   const u=new URL(input);calls.push(u)
   if(u.pathname.includes('3uet-3z4i')&&u.searchParams.get('$select')==='count(*)')return new Response(JSON.stringify([{count:String(rows.length)}]))
   if(u.pathname.includes('3uet-3z4i'))return new Response(JSON.stringify(rows))
   if(u.pathname.includes('az4n-8mr2'))return new Response('[]')
   assert.fail('unexpected source '+u.pathname)
 }
 try{
   for(let i=0;i<3;i++){
     const result=(await (await worker.fetch(request(),env)).json()).results.bmc35
     assert.equal(result.ok,true,result.error)
     const expected=[300,600,649][i]
     assert.equal(result.db_total,expected);assert.equal(result.missing_eligible,649-expected);assert.equal(result.conflicting_keys,1)
     assert.equal(db.prepare('SELECT count(*) c FROM motus_pending_cancellations').get().c,expected+1)
     assert.equal(result.status,i===2?'partial':'draining')
   }
   assert.equal(objects.size,1,'same bounded snapshot should be content-addressed and reused')
   const body=JSON.parse([...objects.values()][0]);assert.equal(body.rows.length,651)
   assert.equal(body.rows.filter(x=>key(x)===key(dup)).length,2)
   const record=db.prepare('SELECT * FROM motus_pending_cancellations WHERE cancel_key=?').get(key(seed[0]))
   assert(record.source_sha256&&record.r2_key)
   assert.equal(db.prepare('SELECT count(*) c FROM motus_pending_cancellations WHERE cancel_key=?').get(key(dup)).c,0)
   const cursor=db.prepare('SELECT * FROM ingestion_cursors').get()
   assert.equal(cursor.ingested_total,649);assert.equal(cursor.upstream_total,651)
   assert.equal(cursor.coverage_pct,99.7);assert.match(cursor.notes,/conflicting_keys=1/)
   assert(calls.filter(u=>u.pathname.includes('3uet-3z4i')&&u.searchParams.has('$limit')).every(u=>u.searchParams.get('$offset')==='0'))
   // Explicit source revision, same valid key: refreshed row references new raw snapshot, preserves first observed time.
   rows=[{...seed[0],insurance_company_name:'Updated synthetic insurer'},...rows.slice(1)]
   await worker.fetch(request(),env)
   const updated=db.prepare('SELECT * FROM motus_pending_cancellations WHERE cancel_key=?').get(key(seed[0]))
   // Prioritized oldest-observed records are selected after missing keys are exhausted.
   assert.equal(updated.first_observed_utc,record.first_observed_utc)
   assert.equal(updated.insurance_company_name,'Updated synthetic insurer')
   assert.notEqual(updated.r2_key,record.r2_key)
   assert(objects.size>=2)
 }finally{globalThis.fetch=oldFetch;db.close()}
})
test('oversized actual source body fails closed, logs failure, and does not claim an empty or complete snapshot',async()=>{
 const {db,env,objects}=environment(),oldFetch=globalThis.fetch
 globalThis.fetch=async input=>{
   const u=new URL(input)
   if(u.searchParams.get('$select')==='count(*)')return new Response('[{"count":"1"}]')
   return new Response('[]',{headers:{'content-length':String(9*1024*1024)}})
 }
 try{
   const r=(await (await worker.fetch(request(),env)).json()).results.bmc35
   assert.equal(r.ok,false);assert.match(r.error,/bounded response size/);assert.equal(objects.size,0)
   assert.equal(db.prepare('SELECT count(*) c FROM motus_pending_cancellations').get().c,0)
   assert.equal(db.prepare('SELECT status FROM harvest_runs').get().status,'error')
 }finally{globalThis.fetch=oldFetch;db.close()}
})
