import test from 'node:test'
import assert from 'node:assert/strict'
import {readFormDRecoveryParent,buildFormDRecoveryCandidates,boundFormDRecovery} from '../src/formdRecovery.js'
import {selectFormDWindowAttempt,formDArchiveMembership} from '../src/formd.js'
const id=n=>'0001000000-26-'+String(n).padStart(6,'0')
const f=(n,fd='2026-12-28')=>({adsh:id(n),fd,cik:'1000000',cikCandidates:['1000000'],ft:'D'})
const time='2027-01-01T06:15:00.000Z'
async function fixture(rows=[f(1)],extra={}){
 const s={schema:'formd-window-membership@2',captured_utc:time,startdt:'2026-12-25',enddt:'2027-01-01',unique_adsh:rows.length,filings:rows,source_conflicting_accessions:[],...extra};
 const bytes=new TextEncoder().encode(JSON.stringify(s))
 const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
 const key='form-d-index/2027-01-01/'+sha+'.json'
 const run={started_at:time,finished_at:time,records_fetched:rows.length,r2_key:key,payload_sha256:sha}
 const env={DB:{prepare:()=>({first:async()=>run})},ARCHIVE:{get:async k=>{assert.equal(k,key);return {size:bytes.byteLength,arrayBuffer:async()=>bytes.buffer}}}}
 return {env,sha,run,bytes}
}
test('exact prior receipt admits only expired candidates, never adds to current coverage',async()=>{
 const {env,sha}=await fixture([f(1),f(2,'2026-12-30'),f(3)])
 const p=await readFormDRecoveryParent(env,'2026-12-29',new Date('2027-01-05'))
 assert.equal(p.state,'verified_prior_receipt')
 const r=buildFormDRecoveryCandidates(p,[f(3)],[],'2026-12-29')
 assert.deepEqual(r.candidates.map(x=>[x.adsh,x.index_receipt_sha256]),[[id(1),sha]])
})
test('digest mismatch or future receipt fails closed; no false historical candidates',async()=>{
 const {env,bytes}=await fixture();bytes[5]^=1
 assert.equal((await readFormDRecoveryParent(env,'2026-12-29',new Date('2027-01-05'))).state,'prior_receipt_unavailable')
 const v=await fixture()
 assert.equal((await readFormDRecoveryParent(v.env,'2026-12-29',new Date('2026-12-31'))).state,'prior_receipt_unavailable')
})
test('historical recovery keeps original provenance, suppresses archived and source conflicts, shares existing attempt budget',async()=>{
 const orig='1'.repeat(64)
 const {env}=await fixture([f(2),f(3)],{recovery_candidates:[{...f(1,'2026-12-23'),index_receipt_sha256:orig}]})
 const p=await readFormDRecoveryParent(env,'2026-12-29',new Date('2027-01-05'))
 const r=buildFormDRecoveryCandidates(p,[],[id(3)],'2026-12-29')
 assert.equal(r.candidates[0].index_receipt_sha256,orig)
 const before=formDArchiveMembership(r.candidates,[{accession_no:id(2),cik:'1000000',file_date:'2026-12-28',form_type:'D'}])
 assert.equal(before.missing.length,1)
 const normal=Array.from({length:50},(_,i)=>f(100+i,'2026-12-30'))
 const attempt=selectFormDWindowAttempt([...before.missing,...normal],'2026-12-29','2027-01-05',35)
 assert.equal(attempt.todo.length,35);assert.equal(attempt.todo[0].adsh,id(1));assert.equal(attempt.todo.filter(x=>x.fd<'2026-12-29').length,1)
 assert.equal(boundFormDRecovery(Array.from({length:2002},(_,i)=>f(i))).overflow,2)
})
