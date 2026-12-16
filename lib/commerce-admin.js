import {timingSafeEqual} from 'node:crypto';
import {useNeon,commerceDb} from './commerce-db.js';
import {requireDashboard,sameOrigin} from './dashboard-auth.js';
import {work,diagnostics,configureCallback} from './commerce-worker.js';
import {queueMail} from './commerce-mail.js';

export function cronAuth(req) {
  const key=process.env.CRON_SECRET;
  if(!key)return false;
  const a=Buffer.from('Bearer '+key),b=Buffer.from(req.headers?.authorization||'');
  return a.length===b.length&&timingSafeEqual(a,b);
}

export async function admin(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  const cron=cronAuth(req);
  if(!cron&&!requireDashboard(req,res,'admin'))return;
  if(!cron&&req.method==='POST'&&!sameOrigin(req))return res.status(403).json({error:'Origen no permitido.'});
  if(!useNeon()||process.env.COMMERCE_READ_ONLY==='1'||process.env.VERCEL_ENV==='preview')return res.status(503).json({error:'Operaciones desactivadas.'});
  const sql=commerceDb();
  try{
    if(req.method==='GET'){
      if(cron)return res.status(200).json(await work('cron',sql));
      const history=await sql`SELECT id,created_at,updated_at,payload->>'to' AS recipient,payload->>'category' AS category,
        status,provider_id,last_error FROM aburto_sales.email_jobs ORDER BY created_at DESC LIMIT 100`;
      const sync=await sql`SELECT status,last_error,count(*)::int AS count FROM aburto_sales.sync_jobs GROUP BY status,last_error`;
      const logs=await sql`SELECT action,created_at,details FROM aburto_sales.audit_log
        WHERE action IN ('retry','sync','reconcile','refresh') ORDER BY created_at DESC LIMIT 8`;
      return res.status(200).json({history,sync,logs});
    }
    if(req.method!=='POST')return res.status(405).end();
    const {action,to,subject,text,id,category}=req.body||{};
    if(action==='diagnostics')return res.status(200).json(await diagnostics(sql));
    if(action==='callback'&&cron)return res.status(200).json(await configureCallback(sql));
    if(action==='message'){
      if(!/^[a-f0-9]{32}$/.test(id)||!['review','personal'].includes(category)||typeof to!=='string'||
        !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)||to.length>254||
        typeof subject!=='string'||!subject.trim()||subject.length>200||/[\r\n]/.test(subject)||
        typeof text!=='string'||!text.trim()||text.length>8000)
        return res.status(400).json({error:'Revisa destinatario, asunto y texto.'});
      const status=await queueMail('aburto/'+category+'/'+id,{to,category,subject,text},sql);
      return res.status(200).json({status});
    }
    if(!['retry','sync','reconcile','refresh'].includes(action))return res.status(400).json({error:'Acción inválida.'});
    return res.status(200).json(await work(action,sql));
  }catch(e){return res.status(503).json({error:'Integración no disponible.',code:e.status||'internal'});}
}
