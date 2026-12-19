import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from './index.js';
const rec={product_sku:'custom_backfill_extract_49',payment_status:'paid',refunded_cents:0,fulfillment_token:'synthetic',amount_cents:4900};
const route=(path,env={})=>worker.fetch(new Request('https://fixture.invalid'+path),env,{});
const env={DB:{prepare:()=>({bind:()=>({first:async()=>rec})})}};
test('server card omits backfill payment destination and preserves $15 dossier',async()=>{
 const j=await (await route('/.well-known/mcp/server-card.json')).json();
 assert.equal(j.commercialOffers.customBackfillAvailability,'paused_pending_scope_verification');
 assert.equal(j.commercialOffers.customBackfillCheckoutUrl,undefined);
 assert.equal(j.commercialOffers.singleEntityDossierUsd,15);
});
test('agent guidance does not send customers to a paused offer',async()=>{
 const s=await (await route('/llms.txt')).text();
 assert.match(s,/unavailable for self-serve purchase/);
 assert.match(s,/Single-Entity Verified Dossier/);
});
test('scope-pending paid record is neither downloadable nor marked fulfilled',async()=>{
 const r=await route('/fulfill?session_id=synthetic',env);assert.equal(r.status,409);assert.equal(r.headers.get('cache-control'),'private, no-store');assert.doesNotMatch(await r.text(),/Download CSV/);
 const d=await route('/fulfill/download?token=synthetic',env);assert.equal(d.status,409);assert.equal((await d.json()).error,'backfill_scope_not_verified');
});
test('human storefront hides the backfill on each feed and preserves subscriptions',async()=>{
 const readOnly={DB:{prepare:()=>({bind:()=>({all:async()=>({results:[]})})})}};
 for(const [path, subscription] of [['/motus','4gMcN69Hw1eC1Z67Yyak00e'],['/form-d','4gM3cwg5U6yW5bidiSak00f']]){
  const res=await route(path,readOnly);
  assert.equal(res.status,200);
  const html=await res.text();
  assert.doesNotMatch(html,/eVqbJ2bPE0aygU03Iiak00d/);
  assert.match(html,/Custom extract unavailable/);
  assert.ok(html.includes(subscription));
 }
});
