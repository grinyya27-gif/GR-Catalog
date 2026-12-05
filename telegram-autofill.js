/* Optional public Telegram metadata; only the owner can start a GitHub lookup. */
(() => {
 const forms=new WeakMap();
 const profile=$('v-prof');
 const namePattern='([a-z][a-z0-9_]{3,31})';
 const publicLink=new RegExp('^(?:https?://)?t\\.me/(?:s/)?'+namePattern+'(?:/[0-9]+)?/?(?:[?#][^\\s]*)?$','i');
 const photoPattern=/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;
 const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const allowedAge=8*60*60*1000;
 const handleOf=value=>publicLink.exec(value.trim())?.[1].toLowerCase()||null;
 const roundedSubscribers=count=>count>=1000?Math.floor(count/1000)*1000:count;
 const refreshMessages=new Map();
 let activeRefresh=null;
 function dataFor(input){
  if(!forms.has(input))forms.set(input,{seq:0,timer:null,handle:null,autoName:null,autoSubs:null,autoAv:null,manualName:false,manualSubs:false,manualAv:false});
  return forms.get(input);
 }
 function message(text,retry=false){
  const node=$('a_lookup');if(node)node.textContent=text;
  const button=$('a_lookup_retry');if(button)button.hidden=!retry;
 }
 async function cached(handle,key){
  let file;
  try{file=await github('/repos/'+repo+'/contents/lookup/'+handle+'.json?ref=telegram-lookup',key)}
  catch(e){if(e.status===404)return null;throw e}
  if(!file||file.encoding!=='base64'||typeof file.content!=='string'||file.content.length>185000)return null;
  try{
   const entry=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(file.content),c=>c.charCodeAt(0))));
   if(entry.handle!==handle||!Number.isSafeInteger(entry.checkedAt)||entry.checkedAt>Date.now()+60000)return null;
   entry.hasTitle=typeof entry.title==='string';
   entry.title=entry.hasTitle?entry.title.trim().slice(0,160).replace(/[\uD800-\uDBFF]$/,''):'';
   if(!Number.isSafeInteger(entry.subs)||entry.subs<0||entry.subs>1e10)entry.subs=null;
   if(typeof entry.av!=='string'||entry.av.length>130000||!photoPattern.test(entry.av))entry.av='';
   return entry;
  }catch(e){return null}
 }
 async function dispatch(handle,key){
  const {response}=await fetchJSON('https://api.github.com/repos/'+repo+'/dispatches',{
   method:'POST',headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+key,'Content-Type':'application/json','X-GitHub-Api-Version':'2022-11-28'},
   body:JSON.stringify({event_type:'catalog-telegram-lookup',client_payload:{channel:handle}})
  });
  if(response.status!==204){
   const error=new Error(response.status===401?'GitHub не принял ключ. Войдите заново.':
    'GitHub не запустил поиск в Telegram.');
   error.status=response.status;throw error;
  }
 }
 async function requestFresh(handle,key,initial,current){
  await dispatch(handle,key);
  for(let i=0;i<17;i++){
   if(!current())return null;
   await delay(i===0?5500:5000);
   if(!current())return null;
   const entry=await cached(handle,key);
   if(entry?.hasTitle&&(!initial||entry.checkedAt>initial.checkedAt)&&current())return entry;
  }
  return null;
 }
 function refreshLabel(id){return activeRefresh?.id===id?'Обновляем…':'Обновить подписчиков'}
 function syncRefreshButtons(){
  for(const button of profile.querySelectorAll('[data-a="refresh_subs"]')){
   button.disabled=!!activeRefresh;
   button.textContent=refreshLabel(button.dataset.i);
  }
 }
 function refreshNotice(id,handle,text){
  refreshMessages.set(id,{handle,text});
  const node=$('subs-status-'+id);
  if(node&&node.dataset.handle===(handle||''))node.textContent=text;
 }
 window.subscriberRefreshHtml=d=>{
  const handle=handleOf(d.link), id=esc(d.id), status=refreshMessages.get(d.id);
  return '<div class="ar-refresh"><button class="sm" type="button" data-a="refresh_subs" data-i="'+id+'"'+
   (activeRefresh?' disabled':'')+'>'+refreshLabel(d.id)+'</button><div class="sub" role="status" id="subs-status-'+id+
   '" data-handle="'+esc(handle||'')+'">'+(status?.handle===handle?esc(status.text):'')+'</div></div>';
 };
 window.resetSubscriberRefresh=()=>{activeRefresh=null;refreshMessages.clear()};
 window.refreshSubscribers=async id=>{
  if(!admin||!ownerKey||busy||activeRefresh||!checkSavedSession())return;
  const channel=D.find(d=>d.id===id);
  if(!channel)return;
  const handle=handleOf(channel.link), key=ownerKey;
  if(!handle){refreshNotice(id,handle,'Нужна публичная ссылка t.me/имя. Для закрытого канала укажите число вручную.');return}
  const request={id};activeRefresh=request;
  const current=()=>activeRefresh===request&&admin&&ownerKey===key&&checkSavedSession();
  const notify=text=>{if(current())refreshNotice(id,handle,text)};
  syncRefreshButtons();
  notify('Запрашиваем свежие данные Telegram… Это может занять около минуты.');
  try{
   const initial=await cached(handle,key);
   if(!current())return;
   const entry=await requestFresh(handle,key,initial,current);
   if(!current())return;
   if(!entry){notify('Telegram пока не ответил. Попробуйте ещё раз.');return}
   if(entry.subs===null){notify('Telegram не показал число подписчиков. Его можно указать вручную.');return}
   if(busy){notify('Сейчас сохраняется другое изменение. Попробуйте ещё раз.');return}
   const count=roundedSubscribers(entry.subs);
   const label=(entry.approximate||count!==entry.subs?'≈ ':'')+n(count);
   const previous=D.find(d=>d.id===id)?.subs;
   await changeCatalog(rows=>{
    if(!current())return false;
    const row=rows.find(d=>d.id===id);
    if(!row||handleOf(row.link)!==handle)throw new Error('Канал удалён или ссылка изменилась. Обновление не сохранено.');
    if(row.subs===count)return false;
    row.subs=count;
   },'Проверено в Telegram. Подписчиков: '+label+'.',()=>{
    if(!current())return;
    const input=$('a_subs');
    if(input&&editId===id&&input.value===String(previous))input.value=String(count);
   },{notify,redrawProfile:false});
  }catch(e){
   if(!current())return;
   if(e.status===401){clearAdmin(e.message);return}
   notify('Не удалось получить данные Telegram. Попробуйте ещё раз или укажите число вручную.');
  }finally{
   if(activeRefresh===request){activeRefresh=null;syncRefreshButtons()}
  }
 };
 function apply(entry,form,announce=true){
  const gotName=!!entry.title,gotSubs=entry.subs!==null,gotAv=!!entry.av;
  const rounded=roundedSubscribers(entry.subs);
  if(gotName&&!form.manualName){$('a_name').value=entry.title;form.autoName=entry.title}
  if(gotSubs&&!form.manualSubs){const value=String(rounded);$('a_subs').value=value;form.autoSubs=value}

  if(gotAv&&!form.manualAv){avTmp=entry.av;$('a_pv').innerHTML=avInner(entry.av,val('a_name'));form.autoAv=entry.av}
  if(!announce)return;
  if(!gotName&&!gotSubs&&!gotAv){message('Telegram не показал данные канала. Заполни поля вручную.',true);return}
  const parts=[];
  if(gotName)parts.push('название');
  if(gotSubs)parts.push((entry.approximate||rounded!==entry.subs?'≈ ':'')+n(rounded)+' подписчиков');
  if(gotAv)parts.push('аватар');
  message('Данные Telegram: '+parts.join(' · ')+(gotName&&gotSubs&&gotAv?'. Можно исправить вручную.':'. Остальное можно заполнить вручную.'));
 }
 async function load(input,form,handle,seq,force){
  if(!admin||!checkSavedSession())return;
  const key=ownerKey;
  const current=()=>admin&&ownerKey===key&&$('a_link')===input&&form.seq===seq;
  if(!current())return;
  message('Получаем данные Telegram… Первый поиск может занять около минуты.');
  try{
   const initial=await cached(handle,key);
   if(!current())return;
   if(!force&&initial&&initial.hasTitle&&Date.now()-initial.checkedAt<(initial.subs===null||!initial.av||!initial.title?180000:allowedAge)){apply(initial,form);return}
   if(!force&&initial&&Date.now()-initial.checkedAt<allowedAge)apply(initial,form,false);
   const entry=await requestFresh(handle,key,initial,current);
   if(!current())return;
   if(entry)apply(entry,form);
   else message('Пока нет ответа. Можно повторить поиск или заполнить поля вручную.',true);
  }catch(e){
   if(!current())return;
   if(e.status===401){clearAdmin(e.message);return}
   message('Не удалось получить данные Telegram. Можно повторить поиск или заполнить поля вручную.',true);
  }
 }
 function choose(input,force=false){
  if(!admin||editId||!input)return;
  const form=dataFor(input), raw=input.value.trim(),handle=handleOf(raw);
  if(!force&&handle===form.handle){if(!handle)message(raw?'Автоподстановка работает для публичной ссылки t.me/имя.':'');return}
  clearTimeout(form.timer);const seq=++form.seq;
  if(handle!==form.handle){
   if(!form.manualName&&form.autoName!==null&&$('a_name').value===form.autoName)$('a_name').value='';
   if(!form.manualSubs&&form.autoSubs!==null&&$('a_subs').value===form.autoSubs)$('a_subs').value='';
   if(!form.manualAv&&form.autoAv&&avTmp===form.autoAv){avTmp=undefined;$('a_pv').innerHTML=avInner('',val('a_name'))}
   form.autoName=null;form.autoSubs=null;form.autoAv=null;form.handle=handle;
  }
  if(!handle){message(raw?'Автоподстановка работает для публичной ссылки t.me/имя.':'');return}
  message('Готовим поиск в Telegram…');
  form.timer=setTimeout(()=>load(input,form,handle,seq,force),force?0:1000);
 }
 profile.addEventListener('input',e=>{
  if(editId)return;
  if(e.target.id==='a_link')choose(e.target);
  if(e.target.id==='a_name'&&$('a_link'))dataFor($('a_link')).manualName=true;
  if(e.target.id==='a_subs'&&$('a_link'))dataFor($('a_link')).manualSubs=true;
 });
 profile.addEventListener('change',e=>{
  if(!editId&&e.target.id==='a_av'&&e.target.files.length&&$('a_link'))dataFor($('a_link')).manualAv=true;
 });
 profile.addEventListener('click',e=>{
  if(editId||!$('a_link'))return;
  if(e.target.closest('[data-a="avdel"]'))dataFor($('a_link')).manualAv=true;
  if(e.target.closest('#a_lookup_retry'))choose($('a_link'),true);
 },true);
})();
