/* The API checks admin sessions and persists changes in SQLite. */
var loadError='',busy=false;
let revision=0,pendingRefresh=null,loginInFlight=false,authTouched=false;

function readState(value) {
 if (!value || !Number.isSafeInteger(value.revision) || value.revision<1 || !Array.isArray(value.channels)) throw new Error('В GitHub сохранён некорректный список каналов.');
 const ids=new Set();
 for (const d of value.channels) {
  if (!d || typeof d.id!=='string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(d.id) || ids.has(d.id) ||
      typeof d.name!=='string' || !d.name.trim() || d.name.length>160 || typeof d.cat!=='string' || !d.cat.trim() || d.cat.length>80 ||
      typeof d.link!=='string' || (d.link && channelLink(d.link)!==d.link) || typeof d.av!=='string' || d.av.length>130000 ||
      (d.av && !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(d.av)) ||
      ![d.subs,d.reach,d.cpm].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=1e10) ||
      !Number.isFinite(d.er) || d.er<0 || d.er>1e5 || !Number.isInteger(d.hot) || d.hot<0 || d.hot>90 ||
      !Array.isArray(d.p) || d.p.length!==3 || !d.p.every(p=>Number.isSafeInteger(p)&&p>0&&p<=1e9)) throw new Error('Проверьте название, категорию, ссылку, цены и остальные поля канала.');
  ids.add(d.id);
 }
 return value;
}
function redrawLists(changed){
 if(changed)fillCats();render();
 if(changed&&tab==='cat')drawBn();
 if(changed&&tab==='pick')drawPk();
 if(changed&&$('a_channels'))$('a_channels').innerHTML=channelAdminHtml();
}
function showState(state){
 if(loaded && state.revision<revision)return;
 const changed=!loaded||state.revision!==revision, was=networkError;
 if(changed){
  D=state.channels;revision=state.revision;loaded=true;
  const ids=new Set(D.map(d=>d.id));
  [sel,fmt,fo].forEach(obj=>Object.keys(obj).forEach(id=>{if(!ids.has(id))delete obj[id]}));
 }
 networkError=false;if(changed||was)redrawLists(changed);
}
async function api(path,method='GET',body){
 const c=new AbortController(),timeout=setTimeout(()=>c.abort(),12000);
 let response,data;
 try{
  const options={method,cache:'no-store',credentials:'same-origin',referrerPolicy:'no-referrer',redirect:'error',signal:c.signal};
  if(body!==undefined){options.headers={'Content-Type':'application/json'};options.body=JSON.stringify(body)}
  response=await fetch('./api/'+path,options);
  data=await response.json();
 }catch(e){throw new Error('Сервер не ответил. Перед повтором обновите каталог и проверьте результат.')}
 finally{clearTimeout(timeout)}
 if(!response.ok){
  const error=new Error(data?.error||'Сервер не смог обработать запрос.');error.status=response.status;throw error;
 }
 return data;
}
function refreshCatalog(){
 if(pendingRefresh)return pendingRefresh;
 pendingRefresh=(async()=>{
  try{showState(readState(await api('catalog')));return true}
  catch(e){
   const msg=loaded?'Не удалось обновить каталог. Показана последняя загруженная версия.':'Не удалось загрузить каталог. Нажмите «Обновить».';
   if(msg!==loadError||!networkError){networkError=true;loadError=msg;redrawLists(false)}
   return false;
  }finally{pendingRefresh=null}
 })();
 return pendingRefresh;
}
function clearAdmin(msg){
 admin=false;editId=null;editBase=null;delArm=null;delBase=null;avTmp=undefined;authMode=msg?'admin':'in';amsg='';
 if(tab==='prof'){drawProf();if($('admin_msg'))$('admin_msg').textContent=msg||''}
}
async function endAdmin(){
 if(busy)return;
 busy=true;notice('Завершаем сеанс…');
 try{await api('admin/logout','POST',{});clearAdmin()}
 catch(e){notice('Не удалось выйти. Попробуйте ещё раз.')}
 finally{busy=false}
}
async function adminLogin(form){
 if(loginInFlight)return;
 const msg=$('admin_msg'),input=$('admin_password'),btn=form.querySelector('button[type="submit"]');
 authTouched=true;loginInFlight=true;btn.disabled=true;msg.textContent='Проверяем логин и пароль…';
 try{
  const state=await api('admin/login','POST',{username:val('admin_username'),password:input.value});
  if(!state.admin)throw new Error('Не удалось открыть кабинет.');
  input.value='';admin=true;authMode='in';amsg='';
  if(tab==='prof')drawProf();
 }catch(e){if($('admin_msg')===msg)msg.textContent=e.message}
 finally{btn.disabled=false;loginInFlight=false}
}
async function restoreAdmin(){
 try{
  const state=await api('admin/session');
  if(!authTouched&&state.admin){admin=true;authMode='in';if(tab==='prof')drawProf()}
 }catch(e){/* The visitor can still enter the login form and try again. */}
}
function notice(text){amsg=text;if($('a_notice'))$('a_notice').textContent=text}
async function changeCatalog(method,id,body,success,onSaved){
 if(!admin||busy)return;
 busy=true;notice('Сохраняем изменения…');
 if($('a_msg'))$('a_msg').textContent='';
 try{
  const state=readState(await api('admin/channels'+(id?'/'+encodeURIComponent(id):''),method,body));
  onSaved();notice(success);showState(state);
  if(tab==='prof')drawProf();
 }catch(e){
  if(e.status===401)clearAdmin(e.message);
  else{
   if(e.status===409&&method==='DELETE'){delArm=null;delBase=null;if($('a_channels'))$('a_channels').innerHTML=channelAdminHtml()}
   notice(e.message);refreshCatalog();
  }
 }finally{busy=false}
}
function refreshVisible(){if(!document.hidden)refreshCatalog()}
refreshCatalog();restoreAdmin();
setInterval(refreshVisible,20000);
window.addEventListener('focus',refreshVisible);
document.addEventListener('visibilitychange',refreshVisible);
