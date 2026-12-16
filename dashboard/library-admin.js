const deliveryLabels={delivered:'Entregado al servidor destinatario',sent:'Aceptado por proveedor',delivery_delayed:'Entrega demorada',bounced:'Rebotado',failed:'Envío fallido',complained:'Marcado como spam',opened:'Abierto (señal de seguimiento)'};
async function loadLibrary(){try{const data=await api('/api/access?library=1&admin=1');const container=$('libraryRows');container.replaceChildren();if(!data.accesses.length){container.textContent='Todavía no hay entregas.';return;}for(const record of data.accesses){const row=document.createElement('div'),details=document.createElement('span');details.textContent=`${record.name||record.email} · ${record.product} · ${record.kind} · ${record.mailState} · ${deliveryLabels[record.deliveryState]||record.deliveryState} · ${record.state}`;row.append(details);for(const [action,label] of [['delivery','Verificar correo'],['resend','Reenviar'],['revoke','Revocar']]){if(record.state!=='Activo')continue;const button=document.createElement('button');button.type='button';button.className='secondary';button.textContent=label;button.addEventListener('click',async()=>{button.disabled=true;try{await api('/api/access?library=1&admin=1',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,id:record.id,requestId:crypto.randomUUID().replaceAll('-','')})});await loadLibrary();}catch(error){$('libraryStatus').textContent=error.message;}finally{button.disabled=false;}});row.append(button);}container.append(row);}}catch(error){$('libraryRows').textContent=error.message;}}
const opsUrl='/api/health?dashboard=operations';
const postData=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
async function loadHistory(){
  try{
    const {history,sync}=await api(opsUrl);
    $('syncSummary').textContent='Sheets · '+sync.map(s=>s.count+' '+(s.status==='done'?'sincronizados':'pendientes')+(s.last_error?' · '+s.last_error:'')).join(' · ');
    $('mailHistory').replaceChildren(...history.map(h=>{
      const row=document.createElement('tr');
      const status=h.status==='accepted'?'Aceptado por Resend':deliveryLabels[h.status]||h.status;
      for(const value of [new Date(h.created_at).toLocaleString('es-MX'),h.recipient,h.category,h.last_error||status,h.provider_id||'—']){
        const cell=document.createElement('td');cell.textContent=value;row.append(cell);
      }
      return row;
    }));
  }catch(e){$('syncSummary').textContent=e.message;}
}
$('opsButtons').onclick=async e=>{
  const action=e.target.dataset.op;if(!action)return;
  e.target.disabled=true;
  try{
    const data=await postData(opsUrl,{action});
    const results=data[action]||data;
    $('opsNotice').textContent=Object.entries(results).map(([k,v])=>k+' · '+(v===true?'Sí':v===false?'No':v)).join('  |  ');
    await loadHistory();if(action==='reconcile')await load();
  }catch(error){$('opsNotice').textContent=error.message;}finally{e.target.disabled=false;}
};
let libraryRequestId='';
function mode(){
  const access=$('mailMode').value==='issue';
  for(const key of ['libraryName','libraryProduct','libraryLanguage','libraryKind'])$(key).parentElement.style.display=access?'':'none';
  for(const key of ['mailSubject','mailText']){
    $(key).required=!access;
    $(key).parentElement.hidden=access;
    $(key).parentElement.style.display=access?'none':'block';
  }
  $('librarySend').textContent=access?'Registrar y enviar':'Enviar correo individual';
  if($('mailMode').value==='review'){
    $('mailSubject').value='¿Qué te pareció el material?';
    $('mailText').value='Hola.\n\nSi lo deseas, puedes compartir tu opinión honesta aquí.\nhttps://www.aburtoprocoach.com/#resenas-productos\n\nGracias por tu tiempo.\nEquipo Andrés Aburto · Pro Coach';
  }
}
$('mailMode').onchange=mode;mode();
$('libraryForm').oninput=()=>{libraryRequestId='';};
$('libraryForm').onsubmit=async event=>{
  event.preventDefault();$('librarySend').disabled=true;
  libraryRequestId ||= crypto.randomUUID().replaceAll('-','');
  const category=$('mailMode').value,to=$('libraryEmail').value.trim(),id=libraryRequestId;
  try{
    const result=category==='issue'
      ? await postData('/api/access?library=1&admin=1',{action:'issue',id,name:$('libraryName').value,email:to,product:$('libraryProduct').value,language:$('libraryLanguage').value,kind:$('libraryKind').value})
      : await postData(opsUrl,{action:'message',id,category,to,subject:$('mailSubject').value,text:$('mailText').value});
    $('libraryStatus').textContent=result.status==='accepted'||result.sent?'Aceptado por el proveedor. Entrega por confirmar.':'Estado · '+result.status;
    $('libraryForm').reset();libraryRequestId='';mode();await loadHistory();await loadLibrary();
  }catch(error){$('libraryStatus').textContent=error.message;}finally{$('librarySend').disabled=false;}
};
$('reloadLibrary').addEventListener('click',loadLibrary);
