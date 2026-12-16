import {createHmac,timingSafeEqual} from 'node:crypto';
import {commerceDb,lookupAccess} from './commerce-db.js';
import {activeAccess,accessHash,libraryProducts,libraryUrl} from './library.js';
import {buildLibraryEmail} from './library-email.js';
import {sendTransactionalEmail,sendPurchaseDeliveryEmail,internalRecipients} from '../api/_email.js';

export async function queueMail(id,payload,sql=commerceDb()) {
  await sql`INSERT INTO aburto_sales.email_jobs(id,payload)
    VALUES (${id},${JSON.stringify(payload)}::jsonb) ON CONFLICT DO NOTHING`;
  return deliverJob(id,sql);
}

async function send(job,sql) {
  const p=job.payload;
  const base={to:p.to,idempotencyKey:job.id,tags:[{name:'category',value:p.category}]};
  if(!p.accessId) return sendTransactionalEmail({...base,subject:p.subject,text:p.text});
  const record=await lookupAccess({id:p.accessId},sql);
  const token=createHmac('sha256',process.env.DASHBOARD_SESSION_SECRET).update('library-access:'+p.accessId).digest('base64url');
  if(!activeAccess(record)||record.email!==p.to||![record.tokenHash,record.resendHash].includes(accessHash(token))) return {blocked:true};
  if(p.category==='digital_delivery') {
    const files=libraryProducts(record.product,record.language).map(f=>({...f,fileUrl:libraryUrl(token,f.slug)}));
    return sendPurchaseDeliveryEmail({sale:{checkoutSessionId:job.checkout_session_id,language:record.language,
      name:record.name,email:p.to,productSlug:record.product,productName:p.productName},
      delivery:{library:true,granted:true,files,fileUrl:libraryUrl(token)}});
  }
  return sendTransactionalEmail({...base,...buildLibraryEmail(record,token)});
}

// A lease covers a crashed invocation. Unknown outcomes outside Resend's 24h window require review.
export async function deliverJob(id,sql=commerceDb()) {
  const [job]=await sql`UPDATE aburto_sales.email_jobs SET
    status=CASE WHEN first_attempt_at < now()-interval '23 hours' THEN 'review' ELSE 'sending' END,
    attempts=attempts+1,first_attempt_at=coalesce(first_attempt_at,now()),updated_at=now(),
    next_attempt_at=now()+interval '2 minutes'
    WHERE id=${id} AND provider_id IS NULL AND status IN ('pending','retry','sending') AND next_attempt_at<=now()
    RETURNING *`;
  if(!job) return (await sql`SELECT status FROM aburto_sales.email_jobs WHERE id=${id}`)[0]?.status;
  if(job.status==='review') return 'review';
  let response;
  try {
    response=await send(job,sql);
    if(!response?.id) throw Object.assign(Error('Mail unavailable'),{code:response?.blocked?'access_blocked':'unconfirmed'});
  } catch(error) {
    const code=/^(resend_\d+|access_blocked)$/.test(error.code)?error.code:'unconfirmed';
    const status=['access_blocked','resend_400','resend_422','resend_409'].includes(code)?'review':'retry';
    await sql`UPDATE aburto_sales.email_jobs SET status=${status},last_error=${code},updated_at=now(),
      next_attempt_at=now()+least(3600,30*power(2,attempts)) * interval '1 second'
      WHERE id=${id} AND status='sending' AND attempts=${job.attempts}`;
    return status;
  }
  // Store a separate, link-free notice in the same transaction as acceptance.
  // Paid products with an owner notification already have their internal copy.
  const noticeTo=internalRecipients().find(address=>address!==job.payload.to);
  const notify=Boolean(noticeTo && (job.payload.category==='library'||job.payload.notifyTeam));
  const noticeId='notice/'+id;
  const buyer=job.payload.category==='digital_delivery';
  const owner=job.payload.category==='sale_notification';
  const notices=await sql`WITH accepted AS (
    UPDATE aburto_sales.email_jobs SET status='accepted',provider_id=${response.id},updated_at=now(),last_error=NULL
      WHERE id=${id} AND status='sending' RETURNING checkout_session_id
    ), access_mail AS (
      UPDATE aburto_sales.library_access SET updated_at=now(),record=record||
        jsonb_build_object('mailId',${response.id}::text,'mailState','Enviado','deliveryState','sent')
      WHERE id=${job.payload.accessId||null} AND EXISTS(SELECT FROM accepted)
      RETURNING record
    ), notice AS (
      INSERT INTO aburto_sales.email_jobs(id,payload)
      SELECT ${noticeId},jsonb_build_object('category','library_notice','to',${noticeTo||null}::text,
        'subject','Copia interna · Acceso a biblioteca',
        'text',concat('Resend aceptó el correo de acceso para ',record->>'email',E'\nProducto · ',record->>'product',
          E'\nTipo · ',record->>'kind',E'\nEl enlace privado se omitió por seguridad.'))
      FROM access_mail WHERE ${notify} ON CONFLICT DO NOTHING RETURNING id
    ), sale_update AS (UPDATE aburto_sales.sales s SET updated_at=now(),
      buyer_email_status=CASE WHEN ${buyer} THEN 'Enviado' ELSE buyer_email_status END,
      owner_email_status=CASE WHEN ${owner} THEN 'Enviado' ELSE owner_email_status END,
      delivery_status=CASE WHEN ${buyer} THEN 'Biblioteca + correo enviados' ELSE delivery_status END,
      payload=CASE WHEN ${buyer} THEN jsonb_set(jsonb_set(payload,'{26}','"Enviado"'),'{27}','"Biblioteca + correo enviados"')
        ELSE jsonb_set(payload,'{16}','"Enviado"') END
      FROM accepted WHERE s.checkout_session_id=accepted.checkout_session_id AND payment_status='paid')
    SELECT id FROM notice`;
  if(notices.length) await deliverJob(noticeId,sql);
  await applyEvents(response.id,sql);
  return 'accepted';
}

export async function applyEvents(provider,sql=commerceDb()) {
  await sql`WITH latest AS (
    SELECT event_type FROM aburto_sales.email_events WHERE provider_id=${provider}
    ORDER BY CASE WHEN event_type IN ('complained','bounced','failed','suppressed') THEN 3
      WHEN event_type='delivered' THEN 2 WHEN event_type='delivery_delayed' THEN 1 ELSE 0 END DESC,received_at DESC LIMIT 1
  ), changed AS (
    UPDATE aburto_sales.email_jobs SET status=latest.event_type,updated_at=now(),last_error=NULL FROM latest
    WHERE provider_id=${provider} AND status IS DISTINCT FROM latest.event_type RETURNING status
  ) UPDATE aburto_sales.library_access SET record=jsonb_set(record,'{deliveryState}',to_jsonb(changed.status)),updated_at=now()
    FROM changed WHERE record->>'mailId'=${provider}`;
}

export async function recordEvent(id,provider,type,sql=commerceDb()) {
  if(!provider||!['sent','delivered','bounced','complained','failed','delivery_delayed','suppressed'].includes(type)) return;
  await sql`INSERT INTO aburto_sales.email_events(id,provider_id,event_type)
    VALUES (${id},${provider},${type}) ON CONFLICT DO NOTHING`;
  await applyEvents(provider,sql);
}

export function signedEvent(body,headers,secret) {
  const id=headers['svix-id'],timestamp=headers['svix-timestamp'];
  if(!id||!secret||!/^\d+$/.test(timestamp)||Math.abs(Date.now()/1000-Number(timestamp))>300) return false;
  const mac=createHmac('sha256',Buffer.from(secret.replace(/^whsec_/,''),'base64'))
    .update(id+'.'+timestamp+'.').update(body).digest();
  return String(headers['svix-signature']||'').split(' ').some(v=>{
    if(!v.startsWith('v1,')) return false;
    const signature=Buffer.from(v.slice(3),'base64');
    return signature.length===mac.length&&timingSafeEqual(signature,mac);
  });
}

export async function receiveMail(body,req,res) {
  const sql=commerceDb();
  const secret=process.env.RESEND_WEBHOOK_SECRET||(await sql`SELECT value FROM aburto_sales.integration_state WHERE key='resend_signing'`)[0]?.value;
  if(!signedEvent(body,req.headers,secret)) return res.status(400).json({error:'Firma inválida.'});
  const e=JSON.parse(body);
  await recordEvent(req.headers['svix-id'],e.data.email_id,e.type.replace(/^email\./,''),sql);
  return res.status(200).json({ok:true});
}
