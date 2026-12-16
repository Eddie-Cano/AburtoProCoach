import {readFileSync} from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { neonConfig } from '@neondatabase/serverless';

export async function postgres(t) {
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(readFileSync(new URL('../../database/commerce-000.sql',import.meta.url),'utf8'));
  await db.exec(readFileSync(new URL('../../database/commerce-001.sql',import.meta.url),'utf8'));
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
