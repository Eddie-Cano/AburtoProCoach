import { pathToFileURL } from 'node:url';
import { googleAccessToken } from '../api/stripe-webhook.js';
import { sheetRequest } from '../lib/reviews.js';
import { accessRows } from '../lib/library.js';
import { commerceDb, useNeon } from '../lib/commerce-db.js';

export function snapshot(sales, library) {
  const nonempty = row => row.some(v => String(v).trim());
  const unique = new Set();
  function key(value) {
    if (unique.has(value)) throw Error('Duplicate source key');
    unique.add(value);
  }
  const purchases = sales.filter(nonempty).map(row => {
    if (!/^cs_[A-Za-z0-9_]+$/.test(row[3]) || !row[13]) throw Error('Invalid sale');
    key(row[3]);
    if (row[14]) key(row[14]);
    return Array.from({length:34},(_,i)=>row[i] ?? '');
  });
  const records = library.filter(nonempty).map(row => {
    if (!/^[a-f0-9]{32}$/.test(row[0]) || !/^[a-f0-9]{64}$/.test(row[8]) ||
        !row[7] || !Number.isFinite(Date.parse(row[16]))) throw Error('Invalid library record');
    key(row[0]);
    key(row[8]);
    const [{row:offset,...record}] = accessRows([row]);
    return record;
  });
  if (!records.length && !purchases.length) throw Error('Empty snapshot');
  return {purchases,records};
}

// A single statement imports both datasets or neither. Never overwrite live records.
export async function loadSnapshot({purchases,records},sql=commerceDb()) {
  const [counts] = await sql`
    WITH empty_store AS (
      SELECT 1 WHERE NOT EXISTS (SELECT FROM aburto_sales.sales)
        AND NOT EXISTS (SELECT FROM aburto_sales.library_access)
    ), sales AS (
      INSERT INTO aburto_sales.sales
        (checkout_session_id,payment_intent_id,payment_status,owner_email_status,buyer_email_status,delivery_status,payload)
      SELECT v->>3,nullif(v->>14,''),v->>13,v->>16,v->>26,v->>27,v
        FROM empty_store,jsonb_array_elements(${JSON.stringify(purchases)}::jsonb) v RETURNING 1
    ), library AS (
      INSERT INTO aburto_sales.library_access (id,token_hash,record)
      SELECT v->>'id',v->>'tokenHash',v FROM empty_store,jsonb_array_elements(${JSON.stringify(records)}::jsonb) v
      RETURNING 1
    ) SELECT (SELECT count(*)::int FROM sales) AS sales,(SELECT count(*)::int FROM library) AS accesses`;
  if (counts.sales !== purchases.length || counts.accesses !== records.length) throw Error('Destination not empty');
  return counts;
}

async function main() {
  if (useNeon()) throw Error('Import before activation');
  const token=process.env.GOOGLE_ACCESS_TOKEN || await googleAccessToken();
  const query=new URLSearchParams();
  for (const range of ["'Ventas'!A2:AH","'Biblioteca privada'!A2:R"]) query.append('ranges',range);
  const {valueRanges}=await sheetRequest(token,'/values:batchGet?'+query);
  if (valueRanges?.length!==2) throw Error('Incomplete source');
  const data=snapshot(...valueRanges.map(r=>r.values || []));
  console.log({sales:data.purchases.length,accesses:data.records.length});
  if (process.argv[2]==='--apply') console.log(await loadSnapshot(data));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(()=>{console.error('Import failed. Check credentials, source format and empty destination.');process.exitCode=1;});
}
