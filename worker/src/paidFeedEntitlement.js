// The locally verified checkout identifies the purchased feed, not a perpetual
// subscription. Read Stripe's live current billing period before release.
// No customer identity, invoice body or payment credentials are retained here.
const MONTHLY = Object.freeze({
  motus_daily_feed_79mo: Object.freeze({link:"plink_1UnpCNJ19ihkTI27eh118hjt",price:"price_1UnpBaJ19ihkTI27VrImXHr8",cents:7900}),
  formd_daily_feed_99mo: Object.freeze({link:"plink_1UnpCNJ19ihkTI27maNqLaby",price:"price_1UnpBaJ19ihkTI27ShSlUQG1",cents:9900}),
});
export const isMonthlyFeed = sku => Object.hasOwn(MONTHLY, sku);
const id = (v,prefix) => typeof v === "object" && v !== null ? id(v.id,prefix) :
  typeof v === "string" && v.startsWith(prefix) && /^[A-Za-z0-9_]+$/.test(v) && v.length<=160 ? v : null;
const denied = () => ({ok:false,status:403,error:"subscription_period_not_paid"});
const unavailable = () => ({ok:false,status:503,error:"subscription_verification_unavailable"});
const one = list => list?.has_more === false && Array.isArray(list.data) && list.data.length===1 ? list.data[0] : null;
async function stripeGet(path, key, deadline) {
  // All paths are built only from validated provider identifiers or fixed query keys.
  const remaining=deadline-Date.now();
  if (remaining<=0) throw Error("stripe_timeout");
  const res=await fetch("https://api.stripe.com/v1/"+path,{
    method:"GET",redirect:"error",headers:{authorization:"Bearer "+key,"Stripe-Version":"2025-06-30.basil",accept:"application/json"},
    signal:AbortSignal.timeout(Math.min(remaining,4000))
  });
  if(!res.ok) throw Error("stripe_read_failed");
  return res.json();
}
export async function verifyPaidFeed(rec,env,{now=Math.floor(Date.now()/1000)}={}) {
  if(!isMonthlyFeed(rec.product_sku)) return {ok:true};
  const c=MONTHLY[rec.product_sku];
  const key=env.STRIPE_FEED_READ_KEY;
  if(typeof key!=="string"||!key.startsWith("rk_live_")) return unavailable();
  const sid=id(rec.checkout_session_id,"cs_live_");
  if(!sid||rec.payment_status!=="paid"||rec.currency!=="usd"||rec.amount_cents!==c.cents||Number(rec.refunded_cents||0)>0) return denied();
  const deadline=Date.now()+12000;
  try{
    const s=await stripeGet("checkout/sessions/"+sid,key,deadline);
    const subId=id(s.subscription,"sub_"), customer=id(s.customer,"cus_");
    if(!s||typeof s.id!=="string") return unavailable();
    if(s.id!==sid||s.livemode!==true||s.status!=="complete"||s.payment_status!=="paid"||s.mode!=="subscription"||
      s.payment_link!==c.link||s.metadata?.offer!==rec.product_sku||s.metadata?.product_family!=="dws_public_signals"||
      s.amount_total!==c.cents||s.currency!=="usd"||!subId||!customer) return denied();
    const sub=await stripeGet("subscriptions/"+subId+"?expand%5B%5D=latest_invoice",key,deadline);
    const item=one(sub.items), price=item?.price, inv=sub.latest_invoice;
    if(!sub||typeof sub.id!=="string"||!item||!price||typeof price!=="object") return unavailable();
    if(sub.id!==subId||sub.livemode!==true||id(sub.customer,"cus_")!==customer||sub.status!=="active"||
      sub.pause_collection||!item||item.quantity!==1||id(price,"price_")!==c.price||price.currency!=="usd"||
      price.unit_amount!==c.cents||price.recurring?.interval!=="month"||price.recurring?.interval_count!==1) return denied();
    const start=item.current_period_start,end=item.current_period_end;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||!(start<=now&&now<end)||end-start>32*86400||
      (Number.isSafeInteger(sub.cancel_at)&&sub.cancel_at<=now)) return denied();
    const invoiceId=id(inv,"in_"), line=one(inv?.lines);
    const invoiceSubscription=id(inv?.parent?.subscription_details?.subscription ?? inv?.subscription,"sub_");
    const details=line?.parent?.subscription_item_details;
    const linePrice=id(line?.pricing?.price_details?.price ?? line?.price,"price_");
    if(!invoiceId||typeof inv!=="object"||!line||!details||!linePrice) return unavailable();
    if(inv.livemode!==true||invoiceSubscription!==subId||
      id(inv.customer,"cus_")!==customer||inv.status!=="paid"||inv.paid_out_of_band===true||inv.currency!=="usd"||
      inv.amount_paid!==c.cents||inv.amount_remaining!==0||inv.total!==c.cents||Number(inv.post_payment_credit_notes_amount||0)>0||
      !["subscription_create","subscription_cycle"].includes(inv.billing_reason)||
      linePrice!==c.price||line.currency!=="usd"||line.quantity!==1||line.amount!==c.cents||
      line.period?.start!==start||line.period?.end!==end||details?.proration!==false||
      id(details?.subscription_item,"si_")!==id(item.id,"si_")||!id(item.id,"si_")||
      (details.subscription!=null&&id(details.subscription,"sub_")!==subId)) return denied();
    const payment=one(await stripeGet("invoice_payments?invoice="+invoiceId+"&limit=2",key,deadline));
    const piId=id(payment?.payment?.payment_intent,"pi_");
    if(!payment||!payment.payment) return unavailable();
    if(payment.livemode!==true||id(payment.invoice,"in_")!==invoiceId||payment.status!=="paid"||
      payment.amount_paid!==c.cents||payment.currency!=="usd"||payment.payment?.type!=="payment_intent"||!piId) return denied();
    const pi=await stripeGet("payment_intents/"+piId+"?expand%5B%5D=latest_charge",key,deadline);
    const charge=pi.latest_charge;
    if(!pi||typeof pi.id!=="string"||!charge||typeof charge!=="object") return unavailable();
    if(pi.id!==piId||pi.livemode!==true||id(pi.customer,"cus_")!==customer||pi.status!=="succeeded"||
      pi.currency!=="usd"||pi.amount_received!==c.cents||!id(charge,"ch_")||typeof charge!=="object"||
      charge.livemode!==true||id(charge.payment_intent,"pi_")!==piId||charge.paid!==true||charge.captured!==true||
      charge.currency!=="usd"||charge.amount!==c.cents||charge.amount_refunded!==0||charge.refunded!==false||charge.disputed!==false) return denied();
    return {ok:true,paidThrough:new Date(end*1000).toISOString()};
  } catch {return unavailable();}
}
