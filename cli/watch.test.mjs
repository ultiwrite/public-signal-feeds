import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('watch keeps IDs local, deduplicates and distinguishes names from IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'signals-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const list = join(dir, 'ids.txt');
  await writeFile(list, '000123,123 789');
  const filing = {cik:'123', entity_name:'Sample', accession_no:'0000000123-26-000001', form_type:'D/A'};
  const paths = [];
  const server = createServer((req,res) => {
    paths.push(req.url);
    res.end(JSON.stringify({rows:[filing,filing,{...filing,cik:'456',entity_name:' SAMPLE '}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const cli = fileURLToPath(new URL('./dws-signals.mjs',import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath,[cli,'watch',list,...args],{
    env:{...process.env,DWS_SIGNALS_BASE:'http://127.0.0.1:'+server.address().port}
  });
  const result = JSON.parse((await run()).stdout);
  assert.equal(result.matches.length,1);
  assert.equal(result.matches[0].amendment,true);
  assert.deepEqual(result.shared_names[0].ciks,['123','456']);
  assert.deepEqual(result.absent_from_sample,['789']);
  const saved = join(dir,'sample.json');
  await writeFile(saved,'[]');
  assert.equal(JSON.parse((await run(saved)).stdout).dossier,null);
  await writeFile(list,'invalid');
  await assert.rejects(run(),/Invalid CIK/);
  assert.deepEqual(paths,['/api/form-d/sample.json']);
});
