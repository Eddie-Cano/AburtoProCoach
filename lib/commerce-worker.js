import {commerceDb} from './commerce-db.js';
import {fulfill,refund,validateCheckout} from './commerce-orders.js';
import {deliverJob,recordEvent} from './commerce-mail.js';
import {sheetRequest} from './reviews.js';
import {googleAccessToken} from '../api/stripe-webhook.js';
import {emailConfiguration} from '../api/_email.js';

async function request(url,key,options={}) {
  const res=await fetch(url,{...options,headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},signal:AbortSignal.timeout(9000)});
  if(!res.ok) throw Object.assign(Error('Integration unavailable'),{status:res.status});
  return res.json();
}
const stripe=path=>request('https://api.stripe.com/v1/'+path,process.env.STRIPE_SECRET_KEY);
const resend=(path,options)=>request('https://api.resend.com/'+path,process.env.RESEND_API_KEY,options);
const url='https://www.aburtoprocoach.com/api/stripe-webhook';
const callback=url+'?resend=1';

export async function diagnostics(sql=commerceDb()) {
  const cfg=emailConfiguration();
  const info={sender:cfg.from==='Andrés Aburto <compras@aburtoprocoach.com>'&&cfg.verifiedSenderConfigured,
    replyTo:/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cfg.replyTo),stripeSignature:!!process.env.STRIPE_WEBHOOK_SECRET,
    testSignature:!!process.env.STRIPE_TEST_WEBHOOK_SECRET};
  const [counts]=await sql`SELECT count(*)::int sales,coalesce(sum((payload->>11)::numeric),0) mxn,
    (SELECT count(*)::int FROM aburto_sales.library_access) accesses FROM aburto_sales.sales
    WHERE payment_status='paid' AND checkout_session_id LIKE 'cs_live_%'`;
  Object.assign(info,counts);
  await Promise.all([
    (async()=>{try{const d=(await resend('domains')).data.find(d=>d.name==='aburtoprocoach.com');
      info.domain=d?.status||'missing';}catch(e){info.domain=e.status||'offline';}})(),
    (async()=>{try{const token=await googleAccessToken(); if(!token)throw Error();
      info.googleAuth=true; await sheetRequest(token,'/values/'+encodeURIComponent("'Ventas'!A1")); info.sheets=true;
      }catch{info.sheets=false;}})(),
    ...[true,false].map(async live=>{const key=live?'stripe':'sandbox';try{
      const result=await request('https://api.stripe.com/v1/webhook_endpoints?limit=100',live?process.env.STRIPE_SECRET_KEY:process.env.STRIPE_TEST_SECRET_KEY);
      info[key]=result.data.some(w=>w.url===url&&w.status==='enabled'&&w.livemode===live);
    }catch(e){info[key]=e.status||'offline';}})
  ]);
  return info;
}

export async function configureCallback(sql=commerceDb()) {
  let existing;
  try {existing=(await resend('webhooks')).data.find(w=>w.endpoint===callback);}
  catch(e){return {configured:false,stage:'list',error:e.status||'offline'};}
  if(existing) return {configured:!!(process.env.RESEND_WEBHOOK_SECRET||
    (await sql`SELECT 1 FROM aburto_sales.integration_state WHERE key='resend_signing'`).length),status:existing.status};
  let result;
  try{ result=await resend('webhooks',{method:'POST',body:JSON.stringify({endpoint:callback,
    events:['email.sent','email.delivered','email.delivery_delayed','email.bounced','email.complained','email.failed','email.suppressed']})}); }catch(e){return {configured:false,stage:'create',error:e.status||'offline'};}
  if(!result.signing_secret) throw Error('Signing secret unavailable');
  await sql`INSERT INTO aburto_sales.integration_state(key,value) VALUES ('resend_signing',${result.signing_secret})
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`;
  return {configured:true,id:result.id};
}

export async function syncSheets(limit=5,sql=commerceDb(),only=null) {
  let done=0,failed=0,token;
  for(let i=0;i<limit;i++){
    const [job]=await sql`UPDATE aburto_sales.sync_jobs SET lease_until=now()+interval '2 minutes',attempts=attempts+1
      WHERE id=(SELECT id FROM aburto_sales.sync_jobs WHERE status='pending' AND next_attempt_at<=now()
        AND (lease_until IS NULL OR lease_until<now()) AND (${only}::text IS NULL OR id=${only})
        ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`;
    if(!job) break;
    try{
      token ||= await googleAccessToken();
      if(!token) throw Error('google_auth');
      const {ref,source}=job.payload, sale=source==='sales';
      const [row]=sale ? await sql`SELECT payload FROM aburto_sales.sales WHERE checkout_session_id=${ref}`
        :await sql`SELECT record FROM aburto_sales.library_access WHERE id=${ref}`;
      const fields='id createdAt name email product language kind state tokenHash mailState mailId acceptedAt privacyVersion agreementVersion lastVisit lastDownload expiresAt deliveryState';
      const values=sale?row.payload:fields.split(' ').map(k=>row.record[k]??'');
      const tab=sale?'Ventas':'Biblioteca privada',column=sale?'D':'A',end=sale?'AH':'R';
      const path=range=>'/values/'+encodeURIComponent("'"+tab+"'!"+range);
      const ids=await sheetRequest(token,path(column+'2:'+column));
      const idx=(ids.values||[]).findIndex(v=>v[0]===ref);
      const target=idx<0?path('A:'+end)+':append?insertDataOption=INSERT_ROWS&':path('A'+(idx+2)+':'+end+(idx+2))+'?';
      await sheetRequest(token,target+'valueInputOption=RAW',idx<0?'POST':'PUT',{values:[values]});
      await sql`UPDATE aburto_sales.sync_jobs SET status=CASE WHEN revision=${job.revision} THEN 'done' ELSE 'pending' END,
        last_error=NULL,lease_until=NULL WHERE id=${job.id}`;
      done++;
    }catch{
      const reason=token?'sheets_write':'google_auth';
      await sql`UPDATE aburto_sales.sync_jobs SET lease_until=NULL,last_error=${reason},
        next_attempt_at=now()+interval '5 minutes' WHERE id=${job.id}`;
      failed++;break;
    }
  }
  return {done,failed};
}

export async function reconcile(sql=commerceDb()) {
  const [state]=await sql`SELECT value FROM aburto_sales.integration_state WHERE key='stripe_cursor'`;
  const cursor=state?JSON.parse(state.value):{since:1790812800};
  const until=cursor.until||Math.floor(Date.now()/1000);
  const params=new URLSearchParams({'created[gte]':cursor.since,'created[lte]':until,limit:'50',
    'expand[]':'data.payment_intent.latest_charge'});
  if(cursor.after) params.set('starting_after',cursor.after);
  const page=await stripe('checkout/sessions?'+params);
  let confirmed=0,recovered=0,revoked=0;
  for(const s of page.data){
    if(!s.livemode||s.metadata?.project!=='andres-aburto'||s.payment_status!=='paid') continue;
    const pi=s.payment_intent,c=pi?.latest_charge;
    const session={...s,payment_intent:pi?.id};
    if(!validateCheckout(session)||pi.status!=='succeeded'||pi.amount_received!==s.amount_total||!c?.paid) continue;
    const event={id:'reconcile/'+s.id,type:'checkout.reconciled'};
    if(c.refunded||c.disputed){
      if(await refund(pi.id,c.disputed?'En disputa':'Reembolsado',{...event,id:'revoke/'+s.id},sql)) revoked++;
      continue;
    }
    confirmed++;
    const result=await fulfill(session,event,sql);
    if(!result.duplicate&&!result.revoked) recovered++;
  }
  const next=page.has_more?{...cursor,until,after:page.data.at(-1).id}:{since:until-7*86400};
  await sql`INSERT INTO aburto_sales.integration_state(key,value) VALUES ('stripe_cursor',${JSON.stringify(next)})
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`;
  return {confirmed,recovered,revoked,more:page.has_more};
}

export async function refreshMail(sql=commerceDb()) {
  const rows=await sql`SELECT provider_id FROM aburto_sales.email_jobs WHERE provider_id IS NOT NULL
    AND status IN ('sent','accepted','delivery_delayed') ORDER BY (status='accepted') DESC,updated_at LIMIT 15`;
  let checked=0;
  const errors={};
  for(const row of rows){
    let error=null;
    try{
      const data=await resend('emails/'+encodeURIComponent(row.provider_id));
      if(data.id!==row.provider_id||!data.last_event)throw Error('Unmatched email');
      await recordEvent('poll/'+row.provider_id+'/'+data.last_event,row.provider_id,data.last_event,sql);
      checked++;
    }catch(e){
      error='lookup_'+(e.status||'unavailable');
      errors[error]=(errors[error]||0)+1;
    }
    await sql`UPDATE aburto_sales.email_jobs SET updated_at=now(),last_error=${error}
      WHERE provider_id=${row.provider_id} AND status IN ('sent','accepted','delivery_delayed')`;
    if(['lookup_401','lookup_403','lookup_429'].includes(error))break;
    await new Promise(resolve=>setTimeout(resolve,550));
  }
  return {checked,errors};
}

export async function work(action,sql=commerceDb()) {
  const result={};
  const tasks={
    retry:async()=>{
      const jobs=await sql`SELECT id FROM aburto_sales.email_jobs WHERE status IN ('pending','sending','retry')
        AND next_attempt_at<=now() AND provider_id IS NULL ORDER BY next_attempt_at LIMIT 10`;
      for(const j of jobs) {await deliverJob(j.id,sql);await new Promise(r=>setTimeout(r,550));}
      return {processed:jobs.length};
    },
    reconcile:()=>reconcile(sql),
    sync:async()=>{
      if(action==='sync') await sql`UPDATE aburto_sales.sync_jobs SET next_attempt_at=now() WHERE status='pending'`;
      return syncSheets(10,sql);
    },
    refresh:()=>refreshMail(sql)
  };
  for(const [key,run] of Object.entries(tasks)) if(action==='cron'||action===key){
    try{result[key]=await run();}catch(e){result[key]={error:e.status||'unavailable'};}
    await sql`INSERT INTO aburto_sales.audit_log(action,details) VALUES (${key},${JSON.stringify(result[key])}::jsonb)`;
  }
  return result;
}
