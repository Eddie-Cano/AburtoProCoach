import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {postgres} from './fixtures/postgres.mjs';
import {deliverJob,recordEvent,signedEvent} from '../lib/commerce-mail.js';
import {fulfill,validateCheckout,refund} from '../lib/commerce-orders.js';
import {reconcile,syncSheets,refreshMail} from '../lib/commerce-worker.js';
import {admin} from '../lib/commerce-admin.js';
import {ExternalAccountClient} from 'google-auth-library';

test('authenticated Resend callbacks reject stale timestamps and altered payloads',()=>{
  const body=Buffer.from('{"type":"email.sent"}'),ts=String(Math.floor(Date.now()/1000));
  const headers={'svix-id':'evt','svix-timestamp':ts,'svix-signature':'v1,'+createHmac('sha256','fixture').update('evt.'+ts+'.').update(body).digest('base64')};
  const secret='whsec_'+Buffer.from('fixture').toString('base64');
  assert.ok(signedEvent(body,headers,secret));
  assert.equal(signedEvent(Buffer.from('changed'),headers,secret),false);
  assert.equal(signedEvent(body,{...headers,'svix-timestamp':'1'},secret),false);
});

test('operations require authenticated admin',async()=>{
  const res={setHeader(){},status(code){this.code=code;return this;},json(){}};
  await admin({method:'POST',headers:{},body:{action:'reconcile'}},res);
  assert.equal(res.code,401);
});

test('concurrent checkouts, failed Resend and Sheets, replay, reconciliation and refunds',async t=>{
  const sql=await postgres(t);
  const vars={COMMERCE_STORE:'neon',DASHBOARD_SESSION_SECRET:'fixture',RESEND_API_KEY:'fixture',
    PURCHASE_FROM_EMAIL:'compras@aburtoprocoach.com',GCP_PROJECT_NUMBER:'1',GCP_WORKLOAD_IDENTITY_POOL_ID:'fixture',
    GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID:'fixture',GCP_SERVICE_ACCOUNT_EMAIL:'fixture@example.com'};
  const old={...process.env};Object.assign(process.env,vars);t.after(()=>{process.env=old;});
  t.mock.method(ExternalAccountClient,'fromJSON',()=>({getRequestHeaders:async()=>new Headers({authorization:'Bearer fixture'})}));
  const session={id:'cs_live_fixture',payment_intent:'pi_fixture',amount_total:52600,currency:'mxn',livemode:true,
    created:Math.floor(Date.now()/1000),payment_status:'paid',customer_details:{email:'fixture@example.com'},
    metadata:{product_slug:'romantizar-la-prep',project:'andres-aburto',kind:'digital',language:'es'}};
  for(const changes of [{currency:'usd'},{amount_total:1},{payment_status:'unpaid'},{metadata:{...session.metadata,product_slug:'bad'}}])
    assert.ok(!validateCheckout({...session,...changes}));
  const event={id:'evt_1',type:'checkout.session.completed'};
  let deliveries=0,owners=0,offline=true,requests=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url.endsWith('/missing'))return Response.json({},{status:404});
    if(url.endsWith('/provider-owner'))return Response.json({id:'provider-owner',last_event:'delivered'});
    if(url.startsWith('https://sheets.googleapis.com')){requests++;return Response.json({},{status:503});}
    if(url.startsWith('https://api.stripe.com/'))return Response.json({data:[{...session,payment_intent:{
      id:session.payment_intent,status:'succeeded',amount_received:52600,latest_charge:{paid:true}}}],has_more:false});
    assert.equal(url,'https://api.resend.com/emails');
    const body=JSON.parse(options.body);
    if(body.tags[0].value==='digital_delivery'){
      deliveries++;
      assert.match(body.text,/Romantizar la Prep/);
      assert.doesNotMatch(body.text,/El Día 29/);
      if(offline)return Response.json({},{status:503});
      return Response.json({id:'provider-buyer'});
    }
    owners++;return Response.json({id:'provider-owner'});
  });
  await Promise.all([fulfill(session,event,sql),fulfill(session,{...event,id:'evt_2'},sql)]);
  assert.equal(deliveries,1);assert.equal(owners,1);
  assert.equal((await sql`select * from aburto_sales.sales`).length,1);
  const records=await sql`select record from aburto_sales.library_access`;
  assert.equal(records.length,1);assert.equal(records[0].record.state,'Activo');
  assert.equal((await syncSheets(1,sql)).failed,1);assert.equal(requests,1);
  assert.equal((await sql`select * from aburto_sales.sync_jobs where status='pending'`).length,2);
  offline=false;
  await sql`update aburto_sales.email_jobs set next_attempt_at=now() where status='retry'`;
  assert.equal((await fulfill(session,event,sql)).duplicate,true);
  assert.equal(deliveries,2);assert.equal(owners,1);
  await recordEvent('evt_mail','provider-buyer','delivered',sql);
  await recordEvent('evt_mail','provider-buyer','delivered',sql);
  await recordEvent('evt_mail2','provider-buyer','sent',sql);
  assert.equal((await sql`select status from aburto_sales.email_jobs where provider_id='provider-buyer'`)[0].status,'delivered');
  await sql`insert into aburto_sales.email_jobs(id,payload,status,provider_id,updated_at)
    values ('legacy','{}','accepted','missing',now()-interval '90 days')`;
  assert.deepEqual(await refreshMail(sql),{checked:1,errors:{lookup_404:1}});
  assert.equal((await reconcile(sql)).confirmed,1);assert.equal(deliveries,2);
  await refund(session.payment_intent,'Reembolsado',{id:'refund',type:'charge.refunded'},sql);
  assert.ok((await fulfill(session,event,sql)).revoked);
  assert.equal((await sql`select record from aburto_sales.library_access`)[0].record.state,'Revocado');
  await sql`insert into aburto_sales.email_jobs(id,payload,first_attempt_at) values ('expired','{}',now()-interval '25 hours')`;
  assert.equal(await deliverJob('expired',sql),'review');
  assert.equal(deliveries,2);
});
