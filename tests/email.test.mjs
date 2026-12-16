import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPurchaseDeliveryEmail } from '../api/_email.js';

test('builds the complete Spanish purchase delivery email', () => {
  const email = buildPurchaseDeliveryEmail({
    name: 'Andrea',
    productName: 'El Día 29',
    fileUrl: 'https://drive.google.com/file/d/example/view',
    telegramWaitlistUrl: 'https://www.aburtoprocoach.com/comunidad-telegram.html',
  });

  assert.equal(email.subject, 'Tu acceso a El Día 29 ya está listo');
  assert.match(email.text, /¡Gracias por tu compra!/);
  assert.match(email.text, /ACCEDER A MI PRODUCTO/);
  assert.match(email.text, /lista de espera/);
  assert.match(email.html, /TU PRODUCTO<br>YA ESTÁ LISTO/);
  assert.match(email.html, /El Día 29/);
});

test('escapes customer-controlled values and rejects unsafe delivery URLs', () => {
  const email = buildPurchaseDeliveryEmail({
    name: '<script>alert(1)</script>',
    productName: 'Libro & guía',
    fileUrl: 'https://drive.google.com/file/d/example/view',
  });

  assert.doesNotMatch(email.html, /<script>/);
  assert.match(email.html, /&lt;script&gt;/);
  assert.match(email.html, /Libro &amp; guía/);
  assert.match(email.html, /Comunidad Aburto/);
  assert.match(email.html, /comunidad-espera\.html/);
  assert.throws(() => buildPurchaseDeliveryEmail({ fileUrl: 'javascript:alert(1)' }));
});


test('commercial BCC is private, deduplicated and excludes codes, links and recovered copies',async t=>{
  const {sendTransactionalEmail}=await import('../api/_email.js');
  const original=process.env;
  process.env={...original,DASHBOARD_ADMIN_EMAIL:'Admin@example.com',ANDRES_DASHBOARD_EMAIL:'coach@example.com',
    RESEND_API_KEY:'fixture',PURCHASE_FROM_EMAIL:'compras@aburtoprocoach.com',VERCEL_ENV:'test',COMMERCE_READ_ONLY:'0'};
  t.after(()=>{process.env=original;});
  let request;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    request=JSON.parse(opts.body);
    return Response.json({id:'fixture'});
  });
  const send=async(category,to='buyer@example.com')=>{
    await sendTransactionalEmail({to,subject:'Test',text:'Hola',idempotencyKey:'fixture/'+category,tags:[{name:'category',value:category}]});
    assert.equal(request.cc,undefined);
    return request.bcc;
  };
  for(const cat of ['personal','review','availability_inquiry','posing_lab','sale_notification','refund_review','library_notice']){
    assert.deepEqual(await send(cat),['admin@example.com','coach@example.com']);
    assert.deepEqual(request.to,['buyer@example.com']);
  }
  assert.deepEqual(await send('sale_notification','ADMIN@example.com'),['coach@example.com']);
  for(const cat of ['digital_delivery','library','library_delivery','community_verification','internal_copy'])
    assert.equal(await send(cat),undefined);
});
