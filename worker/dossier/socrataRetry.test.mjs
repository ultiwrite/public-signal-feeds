import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../src/index.js";

// Exercise the production helper with a deterministic clock-free fetch/sleep
// harness. The additional harvest test verifies its actual Worker wiring.
const source = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const part = source.slice(source.indexOf("const SOCRATA_RETRY_STATUSES"), source.indexOf("\nasync function putR2"));
async function run(shots) {
  let calls = 0;
  const waits = [];
  const mockFetch = async () => {
    const x = shots[calls++] ?? {status: 200};
    if (x.net) throw new Error("network");
    return new Response(JSON.stringify([{count: "1"}]), {
      status: x.status,
      headers: x.retry ? {"retry-after": x.retry} : {},
    });
  };
  const fn = new Function("fetch", "defaultSleep", "DOT_UA", part + "\nreturn socrata;")(
    mockFetch, async ms => waits.push(ms), "mock"
  );
  let success = false;
  try { await fn("dataset", {}); success = true; } catch {}
  return {calls, waits, success};
}

const later = new Date(Date.now()+60000).toUTCString();
for (const [name, shots, calls, waits, success] of [
  ["401 permanent", [{status:401},{status:200}], 1, [], false],
  ["404 permanent", [{status:404},{status:200}], 1, [], false],
  ["429 long delta", [{status:429,retry:"30"},{status:200}], 1, [], false],
  ["503 future HTTP-date", [{status:503,retry:later},{status:200}], 1, [], false],
  ["429 huge delta", [{status:429,retry:"9".repeat(400)},{status:200}], 1, [], false],
  ["429 short delta", [{status:429,retry:"1"},{status:200}], 2, [1000], true],
  ["503 transient", [{status:503},{status:200}], 2, [300], true],
  ["network retry", [{net:true},{status:200}], 2, [300], true],
  ["bounded expiry", [{status:503},{status:503},{status:503}], 3, [300,600], false],
  ["success", [{status:200}], 1, [], true],
]) {
  test(name, async () => assert.deepEqual(await run(shots), {calls, waits, success}));
}

test("authenticated BMC-35 harvest logs deferred upstream failure without archive writes", async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  const logs = [];
  globalThis.fetch = async () => {
    calls++;
    return new Response("limited", {status:429, headers:{"retry-after":"30"}});
  };
  try {
    const env = {
      HARVEST_SECRET:"fixture",
      DB:{prepare(sql){if(sql.startsWith("UPDATE ingestion_cursors"))return {async run(){return {}}};assert.match(sql,/INSERT INTO harvest_runs/); return {
        bind(...args){logs.push(args); return {async run(){return {}}}}
      }}},
      ARCHIVE:{async put(){assert.fail("archive write after failed upstream")}},
    };
    const req = new Request("https://signals.estcheck.com/api/harvest?source=bmc35", {method:"POST",headers:{authorization:"Bearer fixture"}});
    const out = await (await worker.fetch(req,env)).json();
    assert.equal(out.results.bmc35.ok,false);
    assert.match(out.results.bmc35.error,/deferred: Retry-After/);
    assert.equal(calls,1);
    assert.equal(logs.length,1);
  } finally { globalThis.fetch=oldFetch; }
});
