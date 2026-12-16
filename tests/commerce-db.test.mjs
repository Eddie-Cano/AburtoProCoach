import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postgres } from './fixtures/postgres.mjs';
import { snapshot, loadSnapshot } from '../scripts/import-commerce.mjs';
import { insertAccess, accessesFromDb, patchAccess, saveSale, salesFromDb, revokeSale } from '../lib/commerce-db.js';
import { purchaseAccessId } from '../lib/library.js';

test('import, fulfillment retries and revocation in PostgreSQL', async t => {
  const sql=await postgres(t);
  const row=Array(34).fill('');
  row[3]='cs_old';row[13]='paid';row[14]='pi_old';
  const library=[purchaseAccessId('cs_old'),'2026-01-01','','fixture@example.com','pack','es','Compra',
    'Revocado','a'.repeat(64),'Enviado','','','','','','','2030-01-01'];
  assert.throws(()=>snapshot([row,row],[library]));
  const data=snapshot([row],[library]);
  await assert.rejects(loadSnapshot({...data,records:[...data.records,...data.records]},sql));
  assert.deepEqual(await salesFromDb(sql),[]);
  assert.deepEqual(await loadSnapshot(data,sql),{sales:1,accesses:1});
  await assert.rejects(loadSnapshot(data,sql));
  assert.equal((await accessesFromDb(sql))[0].state,'Revocado');
  const sale={checkoutSessionId:'cs_new',paymentIntentId:'pi_new',paymentStatus:'paid',buyerEmailStatus:'Pendiente'};
  await saveSale(sale,sql);
  const record={id:purchaseAccessId('cs_new'),tokenHash:'b'.repeat(64),state:'Activo'};
  await insertAccess(record,sql);
  await patchAccess(record,{mailState:'Enviado'},sql);
  await saveSale({...sale,buyerEmailStatus:'Enviado'},sql);
  await assert.rejects(saveSale(sale,sql));
  await revokeSale('cs_new',record.id,'Reembolsado',sql);
  await assert.rejects(saveSale({...sale,buyerEmailStatus:'Enviado'},sql));
  await assert.rejects(patchAccess(record,{state:'Activo'},sql));
  const rows=await salesFromDb(sql);
  assert.equal(rows.length,2);
  assert.equal(rows.find(v=>v[3]==='cs_new')[13],'Reembolsado');
  assert.ok((await accessesFromDb(sql)).every(r=>r.state==='Revocado'));
});
