// Private read-only feed for the merchant's authorised order tracker.
const trackingReply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'private, no-store, max-age=0','vary':'Authorization','x-content-type-options':'nosniff','x-robots-tag':'noindex, nofollow'}});
const trackingText=(value,max=500)=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').slice(0,max);
const trackingChanged='MAX(created_at, COALESCE(paid_at, created_at))';
const trackingGoogleKeys=new Map();
const trackingDecode=value=>Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
export async function verifyTrackingIdentity(token,env,fetcher=fetch,now=Date.now()){
 try{
  if(typeof token!=='string'||token.length>8192)return false;
  const parts=token.split('.');if(parts.length!==3||parts.some(part=>!part||!/^[A-Za-z0-9_-]+$/.test(part)))return false;
  const header=JSON.parse(new TextDecoder().decode(trackingDecode(parts[0]))),claims=JSON.parse(new TextDecoder().decode(trackingDecode(parts[1])));
  const seconds=Math.floor(now/1000);
  if(header.alg!=='RS256'||typeof header.kid!=='string'||header.kid.length>128||claims.aud!==env.ORDER_TRACKING_GOOGLE_AUDIENCE||!['accounts.google.com','https://accounts.google.com'].includes(claims.iss)||claims.email_verified!==true||String(claims.email||'').toLowerCase()!==String(env.ORDER_TRACKING_GOOGLE_EMAIL||'').toLowerCase()||!Number.isFinite(claims.exp)||claims.exp<=seconds||!Number.isFinite(claims.iat)||claims.iat>seconds+60||claims.exp-claims.iat>7200)return false;
  let entry=trackingGoogleKeys.get(header.kid);
  if(!entry||entry.expires<now){
   const response=await fetcher('https://www.googleapis.com/oauth2/v3/certs',{signal:AbortSignal.timeout(5000)});if(!response.ok)return false;
   const data=await response.json(),jwk=data.keys?.find(key=>key.kid===header.kid&&key.kty==='RSA'&&(!key.alg||key.alg==='RS256'));
   if(!jwk)return false;
   entry={key:await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']),expires:now+300000};
   if(trackingGoogleKeys.size>10)trackingGoogleKeys.clear();trackingGoogleKeys.set(header.kid,entry);
  }
  return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',entry.key,trackingDecode(parts[2]),new TextEncoder().encode(parts[0]+'.'+parts[1]));
 }catch{return false;}
}
export function trackingCursor(time,id){return btoa(JSON.stringify([time,id])).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
export async function orderTrackingFeed(request,env){
 if(env.ORDER_TRACKING_ENABLED!=='true'||!env.ORDER_TRACKING_GOOGLE_AUDIENCE||!env.ORDER_TRACKING_GOOGLE_EMAIL)return trackingReply({error:'Not found.'},404);
 const token=request.headers.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_.-]+)$/)?.[1]||'';
 if(!await verifyTrackingIdentity(token,env))return trackingReply({error:'Order tracking access denied.'},401);
 if(!env.DB)return trackingReply({error:'Order tracking is temporarily unavailable.'},503);
 let cursor=[0,''];
 try{const raw=new URL(request.url).searchParams.get('cursor');if(raw){if(raw.length>180)throw Error();cursor=JSON.parse(atob(raw.replace(/-/g,'+').replace(/_/g,'/')));if(!Array.isArray(cursor)||cursor.length!==2||!Number.isSafeInteger(cursor[0])||cursor[0]<0||!/^$|^R8-PF-[a-f0-9]{32}$/.test(cursor[1]))throw Error();}}
 catch{return trackingReply({error:'Invalid tracking cursor.'},400);}
 const result=await env.DB.prepare(`SELECT id,status,total_cents,created_at,paid_at,details_json,${trackingChanged} AS changed_at FROM orders WHERE mode='live' AND total_cents>500 AND UPPER(COALESCE(json_extract(details_json,'$.reference'),'')) NOT GLOB 'R8-TEST-*' AND UPPER(COALESCE(json_extract(details_json,'$.reference'),'')) NOT GLOB 'R8-SANDBOX-*' AND json_extract(details_json,'$.testKeyHash') IS NULL AND COALESCE(json_extract(details_json,'$.storefrontTest'),0)=0 AND (${trackingChanged}>? OR (${trackingChanged}=? AND id>?)) ORDER BY changed_at,id LIMIT 26`).bind(cursor[0],cursor[0],cursor[1]).all();
 const rows=(result.results||[]).slice(0,25),orders=rows.map(row=>{
  const saved=JSON.parse(row.details_json),customer=saved.customer||{},delivery=saved.delivery||{};
  const lines=Array.isArray(saved.lines)?saved.lines:[{product:{name:saved.name,audience:saved.audience},quantity:saved.quantity,size:saved.size,colour:saved.colour,ribbon:saved.ribbon,personalisation:saved.personalisation}];
  return {id:row.id,reference:trackingText(saved.reference||row.id,80),status:row.status==='paid'?'Paid':'Awaiting payment',submittedAt:row.created_at,paidAt:row.status==='paid'?row.paid_at:null,changedAt:row.changed_at,totalCents:row.total_cents,customer:{name:trackingText(customer.name,120),email:trackingText(customer.email,254),phone:trackingText(customer.phone,25),city:trackingText(customer.city,120),suburb:trackingText(customer.suburb,120),province:trackingText(customer.province,80)},delivery:{methodId:trackingText(delivery.methodId,80),label:trackingText(delivery.label,200),kind:trackingText(delivery.kind,40),details:Array.isArray(delivery.details)?delivery.details.map(line=>trackingText(line,300)):[customer.street,customer.unit,customer.suburb,customer.city,customer.province,customer.postalCode].filter(Boolean).map(line=>trackingText(line,300))},items:lines.map(line=>({name:trackingText(line.product?.name||line.name,200),audience:trackingText(line.product?.audience||line.audience,80),size:trackingText(line.size,60),colour:trackingText(line.colour,60),ribbon:trackingText(line.ribbon,80),surname:trackingText(line.personalisation,100),unitCents:Number(line.unitCents??saved.unitCents)||null,quantity:Number(line.quantity)||0}))};
 });
 const last=rows.at(-1);return trackingReply({orders,nextCursor:last?trackingCursor(last.changed_at,last.id):null,hasMore:(result.results||[]).length>25,serverTime:Date.now()});
}
