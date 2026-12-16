import {createHmac} from 'node:crypto';
import {commerceDb} from './commerce-db.js';
import {saleValues} from './crm.js';
import {purchaseAccessId,accessHash,libraryProducts} from './library.js';
import {LAUNCH} from './launch-config.js';
import {deliverJob} from './commerce-mail.js';

const prices={'5-habitos-dia-29':52600,'romantizar-la-prep':52600,'5-claves':32000,'5-claves-antes-de-competir':32000};
export function validateCheckout(session) {
  const m=session.metadata||{},slug=m.product_slug;
  const amount=slug==='starter-pack' ? (m.offer==='founding'?LAUNCH.foundingPrice:LAUNCH.regularPrice) : prices[slug];
  const email=String(session.customer_details?.email||session.customer_email||'').trim().toLowerCase();
  return m.project==='andres-aburto' && (!m.kind||m.kind==='digital') && ['en','es'].includes(m.language??'es')
    && session.payment_status==='paid' && (!session.mode||session.mode==='payment')
    && session.currency==='mxn' && Number.isInteger(amount) && session.amount_total===amount
    && /^cs_[\w]+$/.test(session.id) && /^pi_[\w]+$/.test(session.payment_intent)
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length<=254;
}

// Only the transaction that inserts a sale may create its access and mail jobs.
export async function fulfill(session,event,sql=commerceDb()) {
  if(!validateCheckout(session)) throw Error('Invalid checkout');
  const m=session.metadata,slug=m.product_slug,language=m.language??'es';
  const id=session.id,accessId=purchaseAccessId(id);
  const files=libraryProducts(slug,language);
  const productName=(session.livemode?'':'[SANDBOX] ')+(slug==='starter-pack'?'Starter Pack':files[0].name)
    +(language==='en'?' — English Edition':'');
  const email=(session.customer_details?.email||session.customer_email).trim().toLowerCase();
  const name=String(session.customer_details?.name||'').slice(0,100);
  const createdAt=new Date(session.created*1000).toISOString();
  const owner=session.livemode && (slug!=='starter-pack'||process.env.SEND_PACK_SALES_EMAIL==='true');
  const sale={checkoutSessionId:id,paymentIntentId:session.payment_intent,saleId:'SALE-'+id.slice(3,21),
    eventId:event.id,paymentLinkId:session.payment_link||'',name,email,phone:session.customer_details?.phone||'',
    amountMxn:session.amount_total/100,currency:'MXN',paymentStatus:'paid',whatsappStatus:'No requerido',
    emailStatus:owner?'Pendiente':'Registrado en Neon',buyerEmailStatus:'Pendiente',deliveryStatus:'Biblioteca habilitada; correo pendiente',
    productSlug:slug,productName,kind:'digital',createdAt,language,offer:m.offer||'',utmSource:m.utm_source,utmCampaign:m.utm_campaign,
    products:files.map(f=>f.name),deliveries:files.map(f=>({slug:f.slug,status:'Biblioteca habilitada'}))};
  const token=createHmac('sha256',process.env.DASHBOARD_SESSION_SECRET).update('library-access:'+accessId).digest('base64url');
  const access={id:accessId,name,email,product:slug,language,kind:session.livemode?'Compra':'Prueba',state:'Activo',
    tokenHash:accessHash(token),createdAt,expiresAt:new Date(Date.now()+86400000*(session.livemode?3650:1)).toISOString(),
    mailState:'Pendiente',mailId:'',deliveryState:'Sin verificar'};
  const jobs=[{key:'aburto/delivery/'+id,category:'digital_delivery',accessId,to:email,productName,notifyTeam:session.livemode&&!owner}];
  if(owner) jobs.push({key:'aburto/sale/'+id,category:'sale_notification',to:'raiznoblemx@gmail.com',
    subject:'Nueva venta: '+productName,text:[productName,name,email,sale.amountMxn+' MXN',id].join('\n')});
  const [result]=await sql`
    WITH purchase AS (
      INSERT INTO aburto_sales.sales(checkout_session_id,payment_intent_id,payment_status,owner_email_status,
        buyer_email_status,delivery_status,payload,access_id,created_at)
      VALUES (${id},${session.payment_intent},'paid',${sale.emailStatus},'Pendiente',${sale.deliveryStatus},
        ${JSON.stringify(saleValues(sale))}::jsonb,${accessId},${createdAt})
      ON CONFLICT(checkout_session_id) DO NOTHING RETURNING checkout_session_id
    ), grant_access AS (
      INSERT INTO aburto_sales.library_access(id,token_hash,record)
      SELECT ${accessId},${access.tokenHash},${JSON.stringify(access)}::jsonb FROM purchase RETURNING id
    ), queue AS (
      INSERT INTO aburto_sales.email_jobs(id,checkout_session_id,payload)
      SELECT j->>'key',checkout_session_id,j FROM purchase,jsonb_array_elements(${JSON.stringify(jobs)}::jsonb) j
    ), log AS (
      INSERT INTO aburto_sales.stripe_events(id,event_type,checkout_session_id,status)
      VALUES (${event.id},${event.type},${id},'recorded') ON CONFLICT DO NOTHING
    ) SELECT EXISTS(SELECT FROM purchase) AS created`;
  const [stored]=await sql`SELECT payment_status,payment_intent_id,payload->>7 AS slug FROM aburto_sales.sales WHERE checkout_session_id=${id}`;
  if(stored.payment_intent_id!==session.payment_intent||stored.slug!==slug) throw Error('Checkout conflict');
  if(stored.payment_status!=='paid') return {revoked:true};
  let pending=false;
  for(const job of jobs) {
    const status=await deliverJob(job.key,sql);
    if(['pending','retry','sending'].includes(status)) pending=true;
  }
  return {duplicate:!result.created,pending};
}

export async function refund(intent,status,event,sql=commerceDb()) {
  const [row]=await sql`WITH revoked AS (
    UPDATE aburto_sales.sales SET payment_status=${status},delivery_status='Biblioteca revocada',
      payload=jsonb_set(jsonb_set(payload,'{13}',to_jsonb(${status}::text)),'{27}','"Biblioteca revocada"'),updated_at=now()
    WHERE payment_intent_id=${intent} RETURNING checkout_session_id,access_id
  ), disabled AS (
    UPDATE aburto_sales.library_access SET record=record||'{"state":"Revocado"}',updated_at=now()
    FROM revoked WHERE id=revoked.access_id
  ), cancelled AS (
    UPDATE aburto_sales.email_jobs j SET status='cancelled',updated_at=now() FROM revoked r
    WHERE j.checkout_session_id=r.checkout_session_id AND provider_id IS NULL
  ), logged AS (
    INSERT INTO aburto_sales.stripe_events(id,event_type,checkout_session_id,status)
    SELECT ${event.id},${event.type},checkout_session_id,'revoked' FROM revoked ON CONFLICT DO NOTHING
  ) SELECT checkout_session_id FROM revoked`;
  return Boolean(row);
}
