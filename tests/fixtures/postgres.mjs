import { PGlite } from '@electric-sql/pglite';
import { neonConfig } from '@neondatabase/serverless';

export async function postgres(t) {
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(`CREATE SCHEMA aburto_sales;
    CREATE TABLE aburto_sales.sales(checkout_session_id text primary key,payment_intent_id text unique,
      payment_status text not null,owner_email_status text,buyer_email_status text,delivery_status text,
      payload jsonb not null,updated_at timestamptz,created_at timestamptz default now());
    CREATE TABLE aburto_sales.library_access(id text primary key,token_hash text unique not null,
      record jsonb not null,updated_at timestamptz);`);
  const sql=async (strings,...params)=>(await db.query(strings.reduce((q,s,i)=>q+(i?'$'+i:'')+s,''),params)).rows;
  const original=neonConfig.fetchFunction;
  t.after(()=>{neonConfig.fetchFunction=original;});
  neonConfig.fetchFunction=async (url,options)=>{
    const {query,params}=JSON.parse(options.body);
    const {fields,rows}=await db.query(query,params,{rowMode:'array'});
    return Response.json({
      fields:fields.map(f=>({name:f.name,dataTypeID:f.dataTypeID})),
      rows:rows.map(row=>row.map(v=>typeof v==='object' && v!==null ? JSON.stringify(v) : v))
    });
  };
  return sql;
}
