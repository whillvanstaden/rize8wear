import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {Script} from 'node:vm';
import worker,{signature,parameterString,validateOrder,resolvePayfastIps} from './worker.mjs';
import {md5} from './md5.mjs';
import {reportMetaPurchase} from './meta-purchase.mjs';
import {catalogue} from './catalogue.mjs';
const origin='https://rize8wear.co.za',base='https://rize8wear-preview.grey-haven-7361.chatgpt.site';
const networkFetch=globalThis.fetch;
globalThis.fetch=(url,options)=>String(url).startsWith('https://cloudflare-dns.com/dns-query?')?Promise.resolve(new Response(JSON.stringify({Status:0,Answer:[{type:1,data:'197.97.145.144'},{type:1,data:'3.163.236.237'}]}))):networkFetch(url,options);
const input=()=>({productId:'christmas-mom-jesus-is-the-reason',size:'M',colour:'Black',quantity:3,delivery:{methodId:'tcg-door'},deliveryConfirmed:true,shippingTermsAccepted:true,customer:{name:'Test Customer',email:'test@example.com',phone:'0820000000',street:'123 Example Street',unit:'',suburb:'Test Suburb',city:'Test City',province:'Gauteng',postalCode:'0001'}});
function environment(){
 const db=new DatabaseSync(':memory:');for(const file of ['0000_orders.sql','0001_meta_purchase.sql'])db.exec(readFileSync(new URL('drizzle/'+file,import.meta.url),'utf8'));
 return {PAYFAST_MODE:'sandbox',PAYFAST_ENABLED:'true',DB:{prepare(sql){return {bind(...args){const statement=db.prepare(sql);return {async first(){return statement.get(...args);},async run(){return statement.run(...args);}};}}}},_db:db};
}
const checkout=(env,body=input())=>worker.fetch(new Request(base+'/api/checkout',{method:'POST',headers:{Origin:origin,'content-type':'application/json','CF-Connecting-IP':'127.0.0.1','User-Agent':'RIZE8 sandbox test browser'},body:JSON.stringify(body)}),env);
const notify=(env,pairs,ip='197.97.145.144')=>worker.fetch(new Request(base+'/api/payfast/notify',{method:'POST',headers:{'CF-Connecting-IP':ip},body:new URLSearchParams(pairs).toString()}),env);
function notification(id,overrides={}){const pairs=Object.entries({m_payment_id:id,pf_payment_id:'123456',payment_status:'COMPLETE',item_name:'RIZE8 test',amount_gross:'654.00',amount_fee:'-5.00',amount_net:'649.00',merchant_id:'10004002',...overrides});pairs.push(['signature',signature(pairs,'payfast',true)]);return pairs;}

function enableMetaTest(env){Object.assign(env,{META_CAPI_ENABLED:'true',META_CAPI_MODE:'test',META_ACCESS_TOKEN:'unit-test-token-not-a-real-credential',META_TEST_EVENT_CODE:'TEST12345'});}
async function mockMeta(action,{failures=0}={}){
 const original=globalThis.fetch,calls=[];
 globalThis.fetch=async(url,options)=>{
  if(String(url).includes('/eng/query/validate'))return new Response('VALID');
  if(String(url).startsWith('https://graph.facebook.com/')){calls.push({url:String(url),body:JSON.parse(options.body)});if(failures-->0)throw Error('network failure with sensitive upstream content');return new Response(JSON.stringify({events_received:1}));}
  return original(url,options);
 };
 try{await action(calls);}finally{globalThis.fetch=original;}
}

test('verified COMPLETE sends one server Purchase with the paid ZAR amount and browser-compatible order ID',async()=>{
 const env=environment();enableMetaTest(env);const order=await(await checkout(env)).json();
 await mockMeta(async calls=>{
  assert.equal((await notify(env,notification(order.orderId,{payment_status:'CANCELLED'}))).status,200);assert.equal(calls.length,0);
  const wrong=notification(order.orderId);wrong.at(-1)[1]='0'.repeat(32);assert.equal((await notify(env,wrong)).status,400);assert.equal(calls.length,0);
  assert.equal((await notify(env,notification(order.orderId))).status,200);assert.equal(calls.length,1);
  const {url,body}=calls[0],event=body.data[0];assert.equal(url,'https://graph.facebook.com/v27.0/1928208843860853/events');assert(!url.includes(env.META_ACCESS_TOKEN));
  assert.equal(body.test_event_code,'TEST12345');assert.equal(event.event_name,'Purchase');assert.equal(event.event_id,order.orderId);assert.equal(event.action_source,'website');assert.equal(event.event_source_url,origin+'/');
  assert.deepEqual(event.custom_data,{value:654,currency:'ZAR'});assert.equal(event.event_time,Math.floor(env._db.prepare('SELECT paid_at FROM orders').get().paid_at/1000));
  assert.equal(event.user_data.em[0],createHash('sha256').update('test@example.com').digest('hex'));assert.equal(event.user_data.client_user_agent,'RIZE8 sandbox test browser');assert(!JSON.stringify(event).includes('test@example.com'));assert(!JSON.stringify(event).includes('Christmas'));
  assert.equal((await notify(env,notification(order.orderId))).status,200);assert.equal(calls.length,1);assert.equal(env._db.prepare('SELECT state FROM meta_purchase_events').get().state,'sent');
 });
});

test('Meta outage preserves paid status and a verified ITN retry sends the same event once',async()=>{
 const env=environment();enableMetaTest(env);const order=await(await checkout(env)).json();
 await mockMeta(async calls=>{
  assert.equal((await notify(env,notification(order.orderId))).status,503);assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'paid');
  const pending=env._db.prepare('SELECT state,last_error FROM meta_purchase_events').get();assert.equal(pending.state,'pending');assert.equal(pending.last_error,'meta_send_failed');
  assert.equal((await notify(env,notification(order.orderId))).status,200);assert.equal(calls.length,2);assert.deepEqual(calls[0].body.data,calls[1].body.data);
  assert.equal((await notify(env,notification(order.orderId))).status,200);assert.equal(calls.length,2);
 },{failures:1});
});

test('concurrent delivery attempts acquire a single persistent send lease',async()=>{
 const env=environment();enableMetaTest(env);const order=await(await checkout(env)).json();env._db.prepare("UPDATE orders SET status='paid',paid_at=?").run(Date.now());
 await mockMeta(async calls=>{await Promise.all([reportMetaPurchase(order.orderId,env),reportMetaPurchase(order.orderId,env)]);assert.equal(calls.length,1);assert.equal(await reportMetaPurchase(order.orderId,env),true);assert.equal(calls.length,1);});
});

test('Sandbox requires Meta Test Events mode; live/test data cannot cross over',async()=>{
 const env=environment();enableMetaTest(env);const order=await(await checkout(env)).json();env._db.prepare("UPDATE orders SET status='paid',paid_at=?").run(Date.now());
 await mockMeta(async calls=>{
  env.META_TEST_EVENT_CODE='';assert.equal(await reportMetaPurchase(order.orderId,env),false);assert.equal(calls.length,0);
  env.META_CAPI_MODE='live';assert.equal(await reportMetaPurchase(order.orderId,env),true);assert.equal(calls.length,0);
  env.META_CAPI_MODE='test';env.META_TEST_EVENT_CODE='TEST12345';env._db.prepare("UPDATE orders SET mode='live'").run();assert.equal(await reportMetaPurchase(order.orderId,env),true);assert.equal(calls.length,0);
  env.META_CAPI_MODE='live';env.META_TEST_EVENT_CODE='';assert.equal(await reportMetaPurchase(order.orderId,env),true);assert.equal(calls.length,1);assert.equal(calls[0].body.test_event_code,undefined);
 });
});

test('private Sandbox checkout and notifications stay isolated from live customer payments',async()=>{
 const env=environment();enableMetaTest(env);Object.assign(env,{PAYFAST_MODE:'live',PAYFAST_MERCHANT_ID:'live-merchant',PAYFAST_MERCHANT_KEY:'live-key',META_CAPI_ENABLED:'false',PAYFAST_SANDBOX_ENABLED:'true',META_SANDBOX_TEST_EVENT_CODE:'TEST12345',PAYFAST_SANDBOX_TOKEN_HASH:createHash('sha256').update('b'.repeat(64)).digest('hex'),PAYFAST_SANDBOX_EXPIRES:new Date(Date.now()+3600000).toISOString()});
 const makeRequest=body=>new Request(base+'/sandbox/api/checkout',{method:'POST',headers:{Origin:origin,'content-type':'application/json','User-Agent':'Sandbox browser'},body:JSON.stringify(body)});
 assert.equal((await worker.fetch(makeRequest({...input(),testKey:'c'.repeat(64),attemptToken:'a'.repeat(64)}),env)).status,404);assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0);
 const body={...input(),testKey:'b'.repeat(64),attemptToken:'a'.repeat(64)};
 const response=await worker.fetch(makeRequest(body),env);assert.equal(response.status,200);const order=await response.json();assert.equal(order.action,'https://sandbox.payfast.co.za/eng/process');assert.equal(order.fields.merchant_id,'10004002');assert.equal(new URL(order.fields.notify_url).pathname,'/sandbox/api/payfast/notify');assert.equal(new URL(order.fields.return_url).pathname,'/sandbox/payment/return');assert.equal(env._db.prepare('SELECT mode FROM orders').get().mode,'sandbox');
 await mockMeta(async calls=>{
  assert.equal((await notify(env,notification(order.orderId))).status,400);assert.equal(calls.length,0);
  const request=new Request(base+'/sandbox/api/payfast/notify',{method:'POST',headers:{'CF-Connecting-IP':'197.97.145.144'},body:new URLSearchParams(notification(order.orderId)).toString()});assert.equal((await worker.fetch(request,env)).status,200);assert.equal(calls.length,1);assert.equal(calls[0].body.test_event_code,'TEST12345');
 });
 const live=await(await checkout(env,{...input(),attemptToken:'a'.repeat(64)})).json();assert.equal(live.action,'https://www.payfast.co.za/eng/process');assert.notEqual(live.orderId,order.orderId);assert.equal(new URL(live.fields.notify_url).pathname,'/api/payfast/notify');
 env.PAYFAST_SANDBOX_EXPIRES='2000-01-01T00:00:00Z';assert.equal((await worker.fetch(makeRequest(body),env)).status,404);
 env.PAYFAST_SANDBOX_ENABLED='false';assert.equal((await worker.fetch(new Request(base+'/sandbox/'),env)).status,404);
});
test('MD5 matches Node for padding boundaries and Unicode',()=>{for(const value of ['','abc','a'.repeat(55),'a'.repeat(56),'a'.repeat(64),'a'.repeat(300),'Geseënde Kersfees'])assert.equal(md5(value),createHash('md5').update(value).digest('hex'));});
test('callback source checks follow official DNS and fail closed when DNS is unavailable',async()=>{
 const urls=[];const ips=await resolvePayfastIps(async url=>{urls.push(url);return new Response(JSON.stringify({Status:0,Answer:[{type:1,data:'3.163.236.237'},{type:5,data:'alias.example'}]}));});
 assert(ips.has('3.163.236.237'));assert(!ips.has('alias.example'));assert.equal(urls.length,5);assert(urls.every(url=>/^https:\/\/cloudflare-dns\.com\/dns-query\?name=(www|ips|w1w|w2w|sandbox)\.payfast\.co\.za&type=A$/.test(url)));
 await assert.rejects(resolvePayfastIps(async()=>new Response('Unavailable',{status:503})),/source validation temporarily unavailable/);
});
test('PayFast encoding uses PHP form encoding and documented ordering',()=>{assert.equal(parameterString([['name','Test !~()*'],['empty','']]),'name=Test+%21%7E%28%29%2A');const pairs=[['name','Test User'],['amount','639.00']];assert.equal(signature(pairs,'phrase'),createHash('md5').update('name=Test+User&amount=639.00&passphrase=phrase').digest('hex'));});
test('server prices ignore client overrides and keep Christmas at R185 for every quantity',()=>{for(const [qty,expected] of [[1,28400],[2,46900],[3,65400]])assert.equal(validateOrder({...input(),quantity:qty,unitCents:1,totalCents:1}).totalCents,expected);assert.throws(()=>validateOrder({...input(),colour:'Green'}));assert.throws(()=>validateOrder({...input(),quantity:-1}));assert.throws(()=>validateOrder({...input(),productId:'fake'}));assert.throws(()=>validateOrder({...input(),deliveryConfirmed:false}));});
test('disabled checkout cannot collect an order',async()=>{const env=environment();env.PAYFAST_ENABLED='false';assert.equal((await checkout(env)).status,503);assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0);});

test('delivery terms require explicit acknowledgement before payment and are stored with the order',async()=>{
 const env=environment();
 for(const shippingTermsAccepted of [undefined,false,'true']){
  const response=await checkout(env,{...input(),shippingTermsAccepted});
  assert.equal(response.status,400);assert.match((await response.json()).error,/read and acknowledge/);
 }
 assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0);
 assert.equal((await checkout(env)).status,200);
 const saved=JSON.parse(env._db.prepare('SELECT details_json FROM orders').get().details_json);
 assert.equal(saved.shippingTermsAccepted,true);assert.equal(saved.shippingTermsVersion,'2026-11-23');
});
test('men, women, cancer and drug orders use R199 each without a bulk discount',()=>{
 for(const productId of ['men-s-outshine-the-darkness','women-s-christian-chick','men-s-i-hate-cancer-men-s','drug-recovery-is-possible']){
  for(const [quantity,total] of [[1,29800],[2,49700],[3,69600]]){
   const order=validateOrder({...input(),productId,quantity,ribbon:'Yellow',totalCents:1});
   assert.equal(order.totalCents,total);assert.equal(order.deliveryCents,9900);
  }
 }
});

test('every catalogue product uses the approved flat price even when clients submit old bulk offers',()=>{
 for(const product of Object.values(catalogue)){
  for(const quantity of [1,3,7]){
   const expectedUnitCents=product.christmas?18500:19900;
   const order=validateOrder({...input(),productId:product.id,quantity,ribbon:'Yellow',price:1,bulkPrice:1,bulkMinimum:1});
   assert.equal(order.lines[0].unitCents,expectedUnitCents,product.id);
   assert.equal(order.subtotalCents,expectedUnitCents*quantity,product.id);
   assert.equal(order.lines[0].discounted,false,product.id);
  }
 }
});
test('regular shirts accept white or black; Christmas retains red',()=>{
 for(const colour of ['Red','Green'])assert.throws(()=>validateOrder({...input(),productId:'men-s-outshine-the-darkness',colour}));
 assert.equal(validateOrder({...input(),productId:'women-s-christian-chick',colour:'White'}).colour,'White');
 assert.equal(validateOrder({...input(),colour:'Red'}).colour,'Red');
});
test('checkout records pending payment and protects customer data',async()=>{const env=environment(),result=await(await checkout(env)).json();assert.equal(result.fields.amount,'654.00');assert.equal(result.action,'https://sandbox.payfast.co.za/eng/process');assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'awaiting_payment');let r=await worker.fetch(new Request(base+'/api/order-status?order='+result.orderId+'&token='+'a'.repeat(64)),env);assert.equal(r.status,404);r=await worker.fetch(new Request(base+'/api/order-status?order='+result.orderId+'&token='+result.token),env);const state=await r.json();assert.equal(state.status,'awaiting_payment');assert(!JSON.stringify(state).includes('test@example.com'));});
test('ITN rejects bad sources, signatures, wrong amounts and server rejection',async()=>{const env=environment(),order=await(await checkout(env)).json();assert.equal((await notify(env,notification(order.orderId),'127.0.0.1')).status,403);const tampered=notification(order.orderId);tampered[tampered.length-1][1]='0'.repeat(32);assert.equal((await notify(env,tampered)).status,400);assert.equal((await notify(env,notification(order.orderId,{amount_gross:'1.00'}))).status,400);const original=globalThis.fetch;try{globalThis.fetch=async()=>new Response('INVALID');assert.equal((await notify(env,notification(order.orderId))).status,400);}finally{globalThis.fetch=original;}assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'awaiting_payment');});
test('only confirmed COMPLETE ITN marks paid; duplicate notifications are safe',async()=>{const env=environment(),order=await(await checkout(env)).json(),original=globalThis.fetch;try{globalThis.fetch=async()=>new Response('VALID');assert.equal((await notify(env,notification(order.orderId,{payment_status:'CANCELLED'}))).status,200);assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'awaiting_payment');assert.equal((await notify(env,notification(order.orderId))).status,200);assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'paid');assert.equal((await notify(env,notification(order.orderId))).status,200);}finally{globalThis.fetch=original;}});
test('browser return URL cannot mark a pending order paid',async()=>{const env=environment(),order=await(await checkout(env)).json();assert.equal((await worker.fetch(new Request(base+'/payment/return?order='+order.orderId+'&token='+order.token),env)).status,200);assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'awaiting_payment');});

test('server combines designs, derives shipping from configuration and stores free collection',async()=>{
 const env=environment(),body={...input(),items:[{productId:'men-s-i-hate-cancer-men-s',size:'M',colour:'Black',ribbon:'Yellow',quantity:1},{productId:'women-s-i-hate-cancer-women-s',size:'L',colour:'White',ribbon:'Purple',quantity:1}],delivery:{methodId:'collect-alberton',feeCents:99999},deliveryCents:1,totalCents:1};
 const order=validateOrder(body);assert.equal(order.totalCents,39800);assert.equal(order.deliveryCents,0);assert.equal(order.lines.length,2);assert.equal(order.customer.street,undefined);
 const result=await(await checkout(env,body)).json();assert.equal(result.fields.amount,'398.00');const record=JSON.parse(env._db.prepare('SELECT details_json FROM orders').get().details_json);assert.equal(record.delivery.methodId,'collect-alberton');assert.equal(record.lines.length,2);
});
test('retired couriers cannot create a review or payment request',async()=>{
 const env=environment();
 for(const methodId of ['pudo-locker','paxi','pargo']){
  const body={...input(),delivery:{methodId,area:'Germiston 1410'},requireConfirmation:true};
  const review=await worker.fetch(new Request(base+'/api/order-review',{method:'POST',headers:{Origin:origin,'content-type':'application/json'},body:JSON.stringify(body)}),env);assert.equal(review.status,400);assert.match((await review.json()).error,/available delivery method/);
  assert.equal((await checkout(env,body)).status,400);
  assert.equal((await worker.fetch(new Request(base+'/api/order-review',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...body,delivery:{...body.delivery,pointId:'made-up'}})}),env)).status,400);
 }
 assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0);
});

test('server rejects missing method or confirmation and recalculates door delivery without trusting client fees',()=>{
 assert.throws(()=>validateOrder({...input(),delivery:null}));assert.throws(()=>validateOrder({...input(),deliveryConfirmed:false}));
 assert.equal(validateOrder({...input(),delivery:{methodId:'tcg-door',feeCents:0},deliveryCents:0}).deliveryCents,9900);
});

test('PayFast and saved delivery charge use the server-priced free-shipping threshold',async()=>{
 for(const [quantity,fee,total] of [[5,9900,109400],[6,0,119400]]){
  const env=environment(),body={...input(),productId:'men-s-outshine-the-darkness',quantity,subtotalCents:100001,deliveryCents:0,delivery:{methodId:'tcg-door',feeCents:0}};
  const order=validateOrder(body);assert.equal(order.deliveryCents,fee);assert.equal(order.delivery.feeCents,fee);assert.equal(order.totalCents,total);
  const response=await checkout(env,body);assert.equal(response.status,200);assert.equal((await response.json()).fields.amount,(total/100).toFixed(2));
  const record=JSON.parse(env._db.prepare('SELECT details_json FROM orders').get().details_json);assert.equal(record.deliveryCents,fee);assert.equal(record.delivery.feeCents,fee);
 }
});

test('server rejects Midrand collection during its holiday closure',()=>{
 const body={...input(),delivery:{methodId:'collect-midrand'}};
 assert.equal(validateOrder(body,{now:new Date('2026-12-15T09:59:59Z')}).deliveryCents,0);
 for(const instant of ['2026-12-15T10:00:00Z','2027-01-06T21:59:59Z'])assert.throws(()=>validateOrder(body,{now:new Date(instant)}),/reopens on 7 January/);
 const order=validateOrder(body,{now:new Date('2027-01-06T22:00:00Z')});assert.equal(order.deliveryCents,0);assert.match(order.delivery.details.join(' '),/90 Bekker Street/);
});

test('payment retries reuse one pending record and reject changed or paid orders',async()=>{
 const env=environment(),body={...input(),reference:'R8-261123-0123456789ABCDEF',attemptToken:'ab'.repeat(32),expectedTotalCents:65400};
 const first=await(await checkout(env,body)).json(),again=await(await checkout(env,body)).json();
 assert.equal(first.orderId,again.orderId);assert.equal(first.token,again.token);assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,1);
 assert.equal(first.fields.custom_str5,body.reference);assert.match(first.fields.custom_str2,/\/r\/R8-PF-/);
 assert.equal((await checkout(env,{...body,quantity:2})).status,409);
 assert.equal((await checkout(env,{...body,attemptToken:'not-a-token'})).status,400);
 env._db.prepare("UPDATE orders SET status='paid'").run();assert.equal((await checkout(env,body)).status,409);
});

test('receipt protects full order details with an unguessable token',async()=>{
 const env=environment(),body={...input(),reference:'R8-261123-0123456789ABCDEF'},result=await(await checkout(env,body)).json();
 assert.equal((await worker.fetch(new Request(base+'/api/order-receipt?order='+result.orderId+'&token='+'0'.repeat(64)),env)).status,404);
 const receipt=await(await worker.fetch(new Request(base+'/api/order-receipt?order='+result.orderId+'&token='+result.token),env)).json();
 assert.equal(receipt.reference,body.reference);assert.match(receipt.orderText,/test@example.com/);assert.match(receipt.orderText,/Size: M/);assert.match(receipt.orderText,/TOTAL: R654/);
 const page=await(await worker.fetch(new Request(base+'/payment/cancel?order='+result.orderId+'&token='+result.token),env)).text();assert.match(page,/wa.me\/27603709033/);assert.match(page,/resume_order=1/);assert.match(page,/api\/order-receipt/);
 assert.doesNotThrow(()=>new Script(page.match(/<script>([\s\S]*?)<\/script>/)[1]));
 const success=await(await worker.fetch(new Request(base+'/payment/return?order='+result.orderId+'&token='+result.token),env)).text();assert.doesNotThrow(()=>new Script(success.match(/<script>([\s\S]*?)<\/script>/)[1]));
});

test('merchant payment email contains courier fee, reference and a complete-order receipt link',async()=>{
 const env=environment(),body={...input(),reference:'R8-261123-0123456789ABCDEF'};
 const result=await(await checkout(env,body)).json();assert.equal(result.fields.email_confirmation,'1');assert.equal(result.fields.confirmation_address,'sales@rize8wear.co.za');
 assert.match(result.fields.item_description,/R8-261123-0123456789ABCDEF/);assert.match(result.fields.item_description,/The Courier Guy 99.00/);assert(result.fields.item_description.includes(result.fields.custom_str2));assert(result.fields.item_description.length<=255);
 const receipt=await worker.fetch(new Request(result.fields.custom_str2),env);assert.equal(receipt.status,200);assert.equal(receipt.headers.get('referrer-policy'),'no-referrer');assert.equal(receipt.headers.get('x-robots-tag'),'noindex, nofollow');
 const page=await receipt.text();assert.match(page,/<pre id="receipt">/);assert.match(page,/Size: M \| Colour: Black/);assert.match(page,/Quantity: 3 \| Unit price: R185/);assert.match(page,/TOTAL: R654/);assert.match(page,/123 Example Street/);assert.match(page,/test@example.com/);assert.match(page,/Payment not confirmed/);assert.doesNotMatch(page,/<script\b|http-equiv\s*=\s*["']?refresh|location\.(replace|href)/i);
});

test('paid merchant email links show every saved item and stay separate from the customer payment redirect',async()=>{
 const env=environment(),body={...input(),items:[{productId:'christmas-mom-jesus-is-the-reason',quantity:3,size:'M',colour:'Black',personalisation:'Cele'},{productId:'men-s-i-hate-cancer-men-s',quantity:1,size:'L',colour:'White',ribbon:'Yellow'},{productId:'women-s-christian-chick',quantity:1,size:'S',colour:'Black'}]};
 const result=await(await checkout(env,body)).json();env._db.prepare("UPDATE orders SET status='paid'").run();
 const response=await worker.fetch(new Request(result.fields.custom_str2),env),page=await response.text();
 assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/private.*no-store/);assert.match(response.headers.get('content-security-policy'),/default-src 'none'/);assert.match(page,/Payment confirmed/);
 for(const text of ['JESUS IS THE REASON','Surname for printing: Cele','I HATE CANCER','CHRISTIAN CHICK','Ribbon print: Yellow','Items: 5','Products subtotal: R953','TOTAL: R1\u00a0052'])assert(page.includes(text),text);
 assert.doesNotMatch(page,/<script\b|location\.|http-equiv\s*=\s*["']?refresh/i);
 assert.equal(env._db.prepare('SELECT COUNT(*) AS n FROM meta_purchase_events').get().n,0);
 const customer=await(await worker.fetch(new Request(result.fields.return_url),env)).text();assert.match(customer,/location\.replace/);assert.match(customer,/payment_return=1/);
});

test('merchant receipts retain historical paid prices and escape customer text',async()=>{
 const env=environment(),result=await(await checkout(env,{...input(),customer:{...input().customer,name:'Test <img src=x onerror=alert(1)>'}})).json();
 const saved=JSON.parse(env._db.prepare('SELECT details_json FROM orders').get().details_json);saved.lines[0].unitCents=17000;saved.lines[0].lineCents=51000;saved.subtotalCents=51000;saved.totalCents=60900;
 env._db.prepare("UPDATE orders SET status='paid',details_json=?,total_cents=?").run(JSON.stringify(saved),60900);
 const page=await(await worker.fetch(new Request(result.fields.custom_str2),env)).text();assert.match(page,/Quantity: 3 \| Unit price: R170/);assert.match(page,/TOTAL: R609/);assert.match(page,/Test &lt;img src=x onerror=alert\(1\)&gt;/);assert.doesNotMatch(page,/<img\b|<script\b/);
});

test('wrong receipt tokens return a generic unavailable page without customer or item details',async()=>{
 const env=environment(),result=await(await checkout(env)).json();const url=new URL(result.fields.custom_str2);url.pathname=url.pathname.replace(/\/[a-f0-9]{64}$/,'/'+'0'.repeat(64));
 const response=await worker.fetch(new Request(url),env),page=await response.text();assert.equal(response.status,404);assert.match(page,/Order unavailable/);assert.doesNotMatch(page,/test@example\.com|123 Example Street|JESUS IS THE REASON/);assert.equal(env._db.prepare('SELECT status FROM orders').get().status,'awaiting_payment');
});

test('live checkout signs the configured merchant credentials and fails closed if missing',async()=>{
 const env=environment();env.PAYFAST_MODE='live';
 assert.equal((await checkout(env)).status,503);
 env.PAYFAST_MERCHANT_ID='12345678';env.PAYFAST_MERCHANT_KEY='test-live-key';env.PAYFAST_PASSPHRASE='TestSecret';
 const result=await(await checkout(env)).json();assert.equal(result.action,'https://www.payfast.co.za/eng/process');assert.equal(result.fields.merchant_id,'12345678');assert.equal(result.fields.signature,signature(Object.entries(result.fields),'TestSecret'));
 const publicConfig=await(await worker.fetch(new Request(base+'/api/payment-config'),env)).json();assert.deepEqual(publicConfig,{enabled:true,sandbox:false});assert(!JSON.stringify(publicConfig).includes('test-live-key'));
});

test('R5 storefront test uses real selections and delivery while preserving normal prices',async()=>{
 const env=environment(),testKey='cd'.repeat(32),body={...input(),testKey,attemptToken:'ab'.repeat(32),reference:'R8-261123-0123456789ABCDEF',items:[{productId:'men-s-i-hate-cancer-men-s',size:'M',colour:'Black',ribbon:'Yellow',quantity:1},{productId:'women-s-i-hate-cancer-women-s',size:'L',colour:'White',ribbon:'Purple',quantity:1}]};
 const post=(path,body)=>worker.fetch(new Request(base+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),env);
 const review=body=>post('/api/test-order-review',body),pay=body=>post('/api/test-checkout',body);
 assert.equal((await pay(body)).status,404);env.PAYFAST_TEST_TOKEN_HASH=createHash('sha256').update(testKey).digest('hex');env.PAYFAST_TEST_EXPIRES=new Date(Date.now()+3600000).toISOString();
 assert.equal((await pay({...body,testKey:'ef'.repeat(32)})).status,404);
 assert.equal((await pay({...body,deliveryConfirmed:false})).status,400);
 assert.equal((await pay({...body,shippingTermsAccepted:false})).status,400);
 assert.equal((await pay({...body,customer:{...body.customer,street:''}})).status,400);
 const checked=await(await review(body)).json();assert.equal(checked.order.totalCents,500);assert.equal(checked.order.originalTotalCents,49700);assert.equal(checked.order.testDiscountCents,49200);assert.equal(checked.order.lines.length,2);
 assert.equal(checked.order.deliveryCents,9900);assert.equal(checked.order.customer.street,'123 Example Street');
 const result=await(await pay({...body,totalCents:1,expectedTotalCents:500})).json();assert.equal(result.fields.amount,'5.00');assert.equal(result.fields.item_name,'RIZE8 R5 LIVE CHECKOUT TEST');
 const stored=JSON.parse(env._db.prepare('SELECT details_json FROM orders').get().details_json);assert.equal(stored.storefrontTest,true);assert.equal(stored.lines.length,2);assert.equal(stored.lines[1].ribbon,'Purple');
 const retry=await(await pay(body)).json();assert.equal(retry.orderId,result.orderId);
 const edited={...body,attemptToken:'ac'.repeat(32),items:body.items.slice(0,1)};const editedResult=await(await pay(edited)).json();assert.notEqual(editedResult.orderId,result.orderId);assert.equal(editedResult.fields.amount,'5.00');
 const regular=await(await checkout(env,{...body,testPayment:true,totalCents:500})).json();assert.equal(regular.fields.amount,'497.00');
 const receipt=await(await worker.fetch(new Request(base+'/api/order-receipt?order='+result.orderId+'&token='+result.token),env)).json();assert.match(receipt.orderText,/Purple/);assert.match(receipt.orderText,/123 Example Street/);assert.match(receipt.orderText,/TEST PAYMENT TOTAL: R5/);assert.equal(receipt.storefrontTest,true);
 const redirect=await worker.fetch(new Request(base+'/payment/test?key='+testKey),env);assert.equal(redirect.status,303);assert.equal(redirect.headers.get('location'),origin+'/#checkout-test='+testKey);
 const original=globalThis.fetch;try{globalThis.fetch=async()=>new Response('VALID');assert.equal((await notify(env,notification(result.orderId,{amount_gross:'5.00',amount_fee:'-1.00',amount_net:'4.00'}))).status,200);}finally{globalThis.fetch=original;}
 assert.equal((await pay(edited)).status,409);assert.equal((await review(body)).status,409);
 env.PAYFAST_TEST_EXPIRES=new Date(Date.now()-1000).toISOString();assert.equal((await pay(body)).status,404);assert.equal((await worker.fetch(new Request(base+'/payment/test?key='+testKey),env)).status,404);
});

