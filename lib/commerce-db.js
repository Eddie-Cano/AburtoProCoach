import { neon } from '@neondatabase/serverless';
import { saleValues } from './crm.js';

export function useNeon() {
  const mode = process.env.COMMERCE_STORE || 'sheets';
  if (!['sheets','neon'].includes(mode)) throw Error('Invalid commerce store');
  return mode === 'neon';
}

export function commerceDb() {
  const url=process.env.COMMERCE_DATABASE_URL||process.env.COMMUNITY_DATABASE_URL;
  if (!url) throw Error('Missing commerce connection');
  return neon(url);
}

export async function salesFromDb(sql = commerceDb()) {
  const rows = await sql`SELECT payload FROM aburto_sales.sales ORDER BY created_at,checkout_session_id`;
  return rows.map(row => row.payload);
}

export async function saveSale(sale, sql = commerceDb()) {
  const values = saleValues({...sale,emailStatus:sale.emailStatus || 'Pendiente'});
  const rows = await sql`
    INSERT INTO aburto_sales.sales AS s
      (checkout_session_id,payment_intent_id,payment_status,owner_email_status,buyer_email_status,delivery_status,payload)
    VALUES (${values[3]},nullif(${values[14]},''),${values[13]},${values[16]},${values[26]},${values[27]},${JSON.stringify(values)}::jsonb)
    ON CONFLICT (checkout_session_id) DO UPDATE SET
      owner_email_status=excluded.owner_email_status,buyer_email_status=excluded.buyer_email_status,
      delivery_status=excluded.delivery_status,payload=excluded.payload,updated_at=now()
    WHERE s.payment_status=excluded.payment_status
      AND s.payment_intent_id IS NOT DISTINCT FROM excluded.payment_intent_id
      AND (s.owner_email_status IS DISTINCT FROM 'Enviado' OR excluded.owner_email_status='Enviado')
      AND (s.buyer_email_status IS DISTINCT FROM 'Enviado' OR excluded.buyer_email_status='Enviado')
    RETURNING checkout_session_id`;
  if (!rows.length) throw Error('Sale changed during fulfillment');
  return { synced:true };
}

export async function insertAccess(record, sql = commerceDb()) {
  await sql`INSERT INTO aburto_sales.library_access (id,token_hash,record)
    VALUES (${record.id},${record.tokenHash},${JSON.stringify(record)}::jsonb)`;
}

export async function accessesFromDb(sql = commerceDb()) {
  const rows = await sql`SELECT record FROM aburto_sales.library_access ORDER BY record->>'createdAt',id`;
  return rows.map(row => row.record);
}

export async function patchAccess(record, changes, sql = commerceDb()) {
  const rows = await sql`UPDATE aburto_sales.library_access
    SET record=record || ${JSON.stringify(changes)}::jsonb,
        token_hash=coalesce(${changes.tokenHash ?? null}::text,token_hash),updated_at=now()
    WHERE id=${record.id} AND token_hash=${record.tokenHash}
      AND (record->>'state'='Activo' OR ${changes.state === 'Revocado'})
    RETURNING id`;
  if (!rows.length) throw Error('Access changed');
}

export async function revokeSale(session, accessId, status, sql = commerceDb()) {
  const rows = await sql`
    WITH revoked AS (
      UPDATE aburto_sales.library_access SET record=record || '{"state":"Revocado"}'::jsonb,updated_at=now()
      WHERE id=${accessId} RETURNING id
    ), result AS (
      SELECT CASE WHEN EXISTS (SELECT FROM revoked) THEN 'Biblioteca revocada'
        ELSE 'Revisión manual de acceso a Drive' END AS delivery
    )
    UPDATE aburto_sales.sales SET payment_status=${status},delivery_status=result.delivery,
      payload=jsonb_set(jsonb_set(payload,'{13}',to_jsonb(${status}::text)),'{27}',to_jsonb(result.delivery)),
      updated_at=now() FROM result WHERE checkout_session_id=${session} RETURNING checkout_session_id`;
  if (!rows.length) throw Error('Unknown purchase');
}

export async function lookupAccess({id,tokenHash},sql=commerceDb()) {
  if (!id && !tokenHash) return null;
  const [row] = tokenHash
    ? await sql`SELECT record FROM aburto_sales.library_access WHERE token_hash=${tokenHash} OR record->>'resendHash'=${tokenHash}`
    : await sql`SELECT record FROM aburto_sales.library_access WHERE id=${id}`;
  return row?.record ?? null;
}
