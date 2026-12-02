import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {orderTrackingFeed,trackingCursor,verifyTrackingIdentity} from './order-tracking.mjs';
const pair=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.subtle.exportKey('jwk',pair.publicKey),kid:'test-order-tracking-key',alg:'RS256'};
const envBase={ORDER_TRACKING_ENABLED:'true',ORDER_TRACKING_GOOGLE_AUDIENCE:'test-app.apps.googleusercontent.com',ORDER_TRACKING_GOOGLE_EMAIL:'rize8wear@gmail.com'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function identity(overrides={}){const now=Math.floor(Date.now()/1000),data=encode({alg:'RS256',kid:jwk.kid})+'.'+encode({iss:'https://accounts.google.com',aud:envBase.ORDER_TRACKING_GOOGLE_AUDIENCE,email:envBase.ORDER_TRACKING_GOOGLE_EMAIL,email_verified:true,iat:now,exp:now+3600,...overrides});return data+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(data))).toString('base64url');}
const certs=async()=>new Response(JSON.stringify({keys:[jwk]}));
test('tracking requires a verified Google identity for the exact merchant account and Apps Script client',async()=>{
 const token=await identity();assert.equal(await verifyTrackingIdentity(token,envBase,certs),true);
 for(const values of [{email:'other@example.com'},{aud:'other-client'},{email_verified:false},{exp:1},{iss:'https://example.com'}])assert.equal(await verifyTrackingIdentity(await identity(values),envBase,certs),false);
 assert.equal(await verifyTrackingIdentity(token.slice(0,-8)+'AAAAAAAA',envBase,certs),false);assert.equal(await verifyTrackingIdentity('none',envBase,certs),false);
});
function database(){
 const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('./drizzle/0000_orders.sql',import.meta.url),'utf8'));
 return {sql,DB:{prepare(query){return {bind(...params){return {all:async()=>({results:sql.prepare(query).all(...params)})};}};}}};
}
test('tracking is disabled until configured and rejects unauthenticated access',async()=>{
 const request=new Request('https://example.com/api/order-tracking');assert.equal((await orderTrackingFeed(request,{})).status,404);assert.equal((await orderTrackingFeed(request,envBase)).status,401);
});
test('private feed paginates without omissions, preserves paid times and excludes tests and secret fields',async()=>{
 await verifyTrackingIdentity(await identity(),envBase,certs);const {sql,DB}=database(),env={...envBase,DB};
 const details={reference:'R8-261202-1234567890ABCDEF',customer:{name:'Test Customer',email:'test@example.com',phone:'0820000000',city:'Cape Town',province:'Western Cape'},delivery:{label:'The Courier Guy',methodId:'tcg-door',details:['123 Test Street']},lines:[{product:{name:'Test T-shirt',audience:'Men'},quantity:2,size:'L',colour:'Black'}],metaTracking:{clientUserAgent:'PRIVATE USER AGENT'}};
 for(let i=0;i<29;i++)sql.prepare('INSERT INTO orders (id,token_hash,status,mode,total_cents,details_json,ip_hash,created_at,paid_at) VALUES (?,?,?,?,?,?,?,?,?)').run('R8-PF-'+i.toString(16).padStart(32,'0'),'PRIVATE HASH',i===28?'paid':'awaiting_payment',i===27?'sandbox':'live',49700,JSON.stringify(i===26?{...details,testKeyHash:'PRIVATE TEST HASH'}:details),'PRIVATE IP HASH',1000,i===28?2000:null);
 for(const [i,extra] of [[29,{reference:'R8-TEST-692FBC7D6673'}],[30,{storefrontTest:true}]])sql.prepare('INSERT INTO orders (id,token_hash,status,mode,total_cents,details_json,ip_hash,created_at,paid_at) VALUES (?,?,?,?,?,?,?,?,?)').run('R8-PF-'+i.toString(16).padStart(32,'0'),'PRIVATE HASH','paid','live',500,JSON.stringify({...details,...extra}),'PRIVATE IP HASH',1500,1600);
 for(const [i,amount,reference] of [[31,500,'R8-LEGACY-LOW-VALUE'],[32,49700,'R8-SANDBOX-LEGACY']])sql.prepare('INSERT INTO orders (id,token_hash,status,mode,total_cents,details_json,ip_hash,created_at,paid_at) VALUES (?,?,?,?,?,?,?,?,?)').run('R8-PF-'+i.toString(16).padStart(32,'0'),'PRIVATE HASH','paid','live',amount,JSON.stringify({...details,reference}),'PRIVATE IP HASH',1500,1600);
 const get=async cursor=>{const r=await orderTrackingFeed(new Request('https://example.com/api/order-tracking'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{headers:{Authorization:'Bearer '+await identity()}}),env);assert.equal(r.headers.get('cache-control'),'private, no-store, max-age=0');assert.equal(r.status,200);return r.json();};
 const first=await get();assert.equal(first.orders.length,25);assert.equal(first.hasMore,true);const second=await get(first.nextCursor);assert.equal(second.orders.length,2);assert.equal(second.hasMore,false);assert.equal(new Set([...first.orders,...second.orders].map(o=>o.id)).size,27);assert.equal(second.orders.at(-1).paidAt,2000);
 assert(!JSON.stringify(first).includes('PRIVATE'));assert.equal(second.orders.at(-1).customer.city,'Cape Town');assert.equal((await get(second.nextCursor)).orders.length,0);
 const bad=await orderTrackingFeed(new Request('https://example.com/api/order-tracking?cursor='+trackingCursor(-1,''),{headers:{Authorization:'Bearer '+await identity()}}),env);assert.equal(bad.status,400);assert.equal(sql.prepare('SELECT count(*) AS n FROM orders').get().n,33);
});
