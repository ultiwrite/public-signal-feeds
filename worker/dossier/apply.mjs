import {readFileSync,writeFileSync} from 'node:fs';
let src=readFileSync(process.argv[2],'utf8');
function edit(a,b){if(src.split(a).length!==2)throw Error('Source changed: '+a);src=src.replace(a,()=>b)}
async function dossier(env,raw){
  const target=String(raw??"").trim();
  if(!target || target.length>180) return null;
  const match=/^(?:(USDOT|DOT|CIK)[\s:#-]*)?0*(\d{1,10})$/i.exec(target);
  const prefix=match?.[1]?.toUpperCase(), id=match?.[2];
  const groups=[];
  async function collect(stream,table,col,value,field){
    const rows=(await env.DB.prepare("SELECT * FROM "+table+" WHERE "+col+" = ?").bind(value).all()).results;
    if(rows.length) groups.push({stream,field,rows});
  }
  if(id && prefix!=="CIK"){
    await collect("motus","motus_events","CAST(usdot_number AS INTEGER)",Number(id),"usdot_number");
    await collect("bmc35","motus_pending_cancellations","CAST(usdot_number AS INTEGER)",Number(id),"usdot_number");
  }
  if(!prefix || prefix==="CIK"){
    await collect("formd","form_d_filings",id?"CAST(cik AS INTEGER)":"trim(entity_name) COLLATE NOCASE",id?Number(id):target,"cik");
  }
  const keys=new Set(groups.flatMap(g=>g.rows.map(row=>g.field+":"+Number(row[g.field]))));
  if(keys.size!==1 || !groups.length || groups.some(g=>g.rows.some(row=>!(Number(row[g.field])>0)))) return null;
  const key=[...keys][0].split(":");
  return {reference:(key[0]==="cik"?"CIK ":"USDOT ")+key[1],groups};
}
async function dossierResponse(env,rec,format){
  const data=await dossier(env,(rec.custom_input||"").replace(/^entity_target=/,""));
  const headers={"cache-control":"private, no-store","referrer-policy":"no-referrer"};
  if(!data) return jsonR({error:"No unique archived match. Contact support for manual review or a refund."},422,headers);
  const rows=data.groups.flatMap(g=>g.rows.map(r=>({...r,source_stream:g.stream})));
  let response;
  if(format==="json") response=jsonR({reference:data.reference,count:rows.length,rows},200,headers);
  else {
    const cols=[...new Set(rows.flatMap(r=>Object.keys(r)))];
    const cell=v=>csv(typeof v==="string" && /^\s*[=+@-]/.test(v)?"'"+v:v);
    response=new Response([cols.join(","),...rows.map(r=>cols.map(k=>cell(r[k])).join(","))].join("\r\n"),{headers:{...headers,"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=dossier.csv"}});
  }
  await env.DB.prepare("UPDATE realized_payments SET fulfilled_at=COALESCE(fulfilled_at,?) WHERE fulfillment_token=?").bind(new Date().toISOString(),rec.fulfillment_token).run();
  return response;
}
edit('const VER = "2.0.0";','const VER = "2.0.1";');
edit('async function handleMcp',dossier.toString()+'\n'+dossierResponse.toString()+'\nasync function handleMcp');
edit('    { name:"get_archive_status"',`    { name:"check_dossier_coverage", description:"Free archive coverage check for a USDOT number, SEC CIK or exact Form D issuer. Returns counts and an optional $15 single-entity export link only for a unique match. No purchase is made.", inputSchema:{type:"object",properties:{target:{type:"string",maxLength:180}},required:["target"],additionalProperties:false}, annotations:{readOnlyHint:true} },
    { name:"get_archive_status"`);
edit('    if (n === "get_archive_status")',`    if (n === "check_dossier_coverage") {
      const found=typeof a.target==="string"?await dossier(env,a.target):null;
      const result=found?{reference:found.reference,coverage:found.groups.map(g=>({stream:g.stream,count:g.rows.length})),price_usd:15,checkout:PAY.dossier_15,instructions:"Enter the exact reference above at checkout. Export includes archived records only."}:{available:false,reason:"No unique match. Use USDOT or CIK followed by the number."};
      return jsonR({jsonrpc:"2.0",id,result:{content:[{type:"text",text:JSON.stringify(result)}]}});
    }
    if (n === "get_archive_status")`);
edit('"query_federal_awards","get_archive_status"','"query_federal_awards","get_archive_status","check_dossier_coverage"');
edit('query_federal_awards, get_archive_status','query_federal_awards, get_archive_status, check_dossier_coverage');
edit('          const cf = (s.custom_fields',`          if (!SKUS.has(sku)) return jsonR({ok:true,ignored:"unrelated_offer"});
          const cf = (s.custom_fields`);
edit('      const tok = encodeURIComponent(rec.fulfillment_token);',`      if(rec.payment_status!=="paid"||!SKUS.has(rec.product_sku)||rec.refunded_cents>0) return jsonR({error:"order_unavailable"},403);
      const tok = encodeURIComponent(rec.fulfillment_token);
      if(rec.product_sku==="single_entity_dossier_15"){
        const view=htmlR(page("Your archived dossier","Single entity export","<h1>Your archived dossier</h1><p>"+esc((rec.custom_input||"").replace(/^entity_target=/,""))+"</p><a class='btn' href='/fulfill/download?token="+tok+"&amp;format=csv'>Download CSV</a> <a class='btn' href='/fulfill/download?token="+tok+"&amp;format=json'>Download JSON</a>"));
        view.headers.set("cache-control","private, no-store");
        view.headers.set("referrer-policy","no-referrer");
        return view;
      }`);
edit('      if (!rec) return jsonR({ ok:false, error:"invalid_or_unpaid_token" }, 403);',`      if (!rec||!SKUS.has(rec.product_sku)||rec.refunded_cents>0) return jsonR({ ok:false, error:"invalid_or_unpaid_token" }, 403);
      if(rec.product_sku==="single_entity_dossier_15") return dossierResponse(env,rec,fmt);`);
writeFileSync(process.argv[3],src);
