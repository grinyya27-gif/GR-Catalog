/* Only an explicit opt-in keeps the verified owner key in this browser. */
const repo = 'grinyya27-gif/GR-Catalog';
const ownerLogin = repo.split('/')[0].toLowerCase();
const stateBranch = 'catalog-data';
const contentsPath = '/repos/' + repo + '/contents/catalog.json';
const publicData = 'https://raw.githubusercontent.com/' + repo + '/refs/heads/' + stateBranch + '/catalog.json';
const rememberStorage = 'gr_catalog_admin_v1:'+repo;
const rememberMs = 8*60*60*1000;
const expiredLogin = 'Срок сохранённого входа истёк. Войдите снова.';
const fineGrainedKey = /^github_pat_[A-Za-z0-9_]{20,250}$/;
var loadError='',busy=false;
let revision=0,pendingRefresh=null,ownerKey='',loginInFlight=false;
let activeSaved=null,expiryTimer=null;

function forgetLogin(){
 try{localStorage.removeItem(rememberStorage)}catch(e){/* Storage is not available. */}
}
function savedLogin(){
 try{
  const raw=localStorage.getItem(rememberStorage);
  if(raw===null)return null;
  const entry=JSON.parse(raw), now=Date.now();
  if(entry&&typeof entry.key==='string'&&fineGrainedKey.test(entry.key)&&
     Number.isSafeInteger(entry.until)&&entry.until>now&&entry.until<=now+rememberMs)return entry;
 }catch(e){/* A bad value or disabled storage is treated as no saved login. */}
 forgetLogin();return null;
}
function sameLogin(a,b){return !!(a&&b&&a.key===b.key&&a.until===b.until)}
function rememberLogin(key){
 const entry={key,until:Date.now()+rememberMs};
 try{localStorage.setItem(rememberStorage,JSON.stringify(entry));return entry}
 catch(e){return null}
}
function checkSavedSession(){
 if(!activeSaved)return true;
 if(activeSaved.until<=Date.now()){clearAdmin(expiredLogin,false);savedLogin();return false}
 if(!sameLogin(activeSaved,savedLogin())){clearAdmin('Сохранённый вход завершён.',false);return false}
 return true;
}


function readState(value) {
 if (!value || !Number.isSafeInteger(value.revision) || value.revision<1 || !Array.isArray(value.channels)) throw new Error('В GitHub сохранён некорректный список каналов.');
 const ids=new Set();
 for (const d of value.channels) {
  if (!d || typeof d.id!=='string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(d.id) || ids.has(d.id) ||
      typeof d.name!=='string' || !d.name.trim() || d.name.length>160 || typeof d.cat!=='string' || !d.cat.trim() || d.cat.length>80 ||
      (d.cats!==undefined&&!validChannelCategories(d.cats)) ||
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
async function fetchJSON(url,options){
 const c=new AbortController(),timeout=setTimeout(()=>c.abort(),12000);
 try{
  const response=await fetch(url,Object.assign({cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:c.signal},options));
  const data=await response.json().catch(()=>null);
  return {response,data};
 }finally{clearTimeout(timeout)}
}
function refreshCatalog(){
 if(pendingRefresh)return pendingRefresh;
 pendingRefresh=(async()=>{
  try{
   const {response,data}=await fetchJSON(publicData+'?gr='+Date.now());
   if(!response.ok)throw new Error();
   showState(readState(data));return true;
  }catch(e){
   const msg=loaded?'Не удалось обновить каталог. Показана последняя загруженная версия.':'Не удалось загрузить общий каталог. Нажмите «Обновить».';
   if(msg!==loadError||!networkError){networkError=true;loadError=msg;redrawLists(false)}
   return false;
  }finally{pendingRefresh=null}
 })();
 return pendingRefresh;
}
async function github(path,key,body){
 const write=body!==undefined;
 let result;
 try{
  const headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+key,'X-GitHub-Api-Version':'2022-11-28'};
  if(write)headers['Content-Type']='application/json';
  result=await fetchJSON('https://api.github.com'+path,{method:write?'PUT':'GET',headers,body:write?JSON.stringify(body):undefined});
 }catch(e){throw new Error(write?'Нет подтверждения записи. Обновите список и проверьте результат перед повтором.':'Не удалось связаться с GitHub.')}
 const {response:r,data}=result;
 if(!r.ok){
  const limited=r.status===429||r.headers.get('x-ratelimit-remaining')==='0'||r.headers.has('retry-after')||/rate limit/i.test(data?.message||'');
  const message=r.status===401?'GitHub не принял ключ. Проверьте его или создайте новый.':
   r.status===409||r.status===422?'GitHub не записал изменение. Обновите список и проверьте его перед повтором.':
   limited?'GitHub ограничил число запросов. Попробуйте позже.':
   r.status===403||r.status===404?'Нет доступа к каталогу. Для ключа выберите GR-Catalog и Contents: Read and write.':
   write?'GitHub не подтвердил запись. Проверьте список перед повтором.':'GitHub не смог загрузить каталог.';
  const err=new Error(message);err.status=r.status;err.invalidLogin=r.status===401||(!limited&&(r.status===403||r.status===404));throw err;
 }
 return data;
}
function clearAdmin(msg,forget=true){
 if(forget)forgetLogin();
 clearTimeout(expiryTimer);expiryTimer=null;activeSaved=null;
 admin=false;ownerKey='';editId=null;delArm=null;avTmp=undefined;authMode=msg?'admin':'in';amsg='';
 if(typeof resetSubscriberRefresh==='function')resetSubscriberRefresh();
 if(tab==='prof'){drawProf();if($('admin_msg'))$('admin_msg').textContent=msg||''}
}
function endAdmin(){clearAdmin()}
async function verifyAdmin(key){
 const who=await github('/user',key);
 if(!who||typeof who.login!=='string'||who.login.toLowerCase()!==ownerLogin){
  const error=new Error('Вход разрешён только владельцу '+ownerLogin+'.');error.invalidLogin=true;throw error;
 }
 const details=await github('/repos/'+repo,key);
 if(!details||!details.permissions||!details.permissions.push){
  const error=new Error('У аккаунта нет доступа на запись в GR-Catalog.');error.invalidLogin=true;throw error;
 }
 return readGitState(key);
}
function openAdmin(key,state,entry,message=''){
 ownerKey=key;admin=true;authMode='in';amsg=message;activeSaved=entry;
 clearTimeout(expiryTimer);
 if(entry)expiryTimer=setTimeout(checkSavedSession,Math.max(0,entry.until-Date.now()));
 showState(state);
 if(tab==='prof')drawProf();
}
async function adminLogin(btn){
 const msg=$('admin_msg'),input=$('admin_key'),key=input.value.trim(),wanted=$('admin_remember').checked;
 if(loginInFlight)return;
 if(!fineGrainedKey.test(key)){msg.textContent='Вставьте fine-grained ключ GitHub (начинается с github_pat_).';return}
 loginInFlight=true;btn.disabled=true;msg.textContent='Проверяем доступ…';
 try{
  const {state}=await verifyAdmin(key);
  if($('admin_msg')!==msg)return;
  input.value='';
  if(!wanted)forgetLogin();
  const entry=wanted?rememberLogin(key):null;
  openAdmin(key,state,entry,wanted&&!entry?'Этот браузер не смог запомнить вход. Он действует до закрытия страницы.':'');
 }catch(e){if($('admin_msg')===msg)msg.textContent=e.message}
 finally{btn.disabled=false;loginInFlight=false}
}
async function restoreAdmin(){
 if(admin||loginInFlight)return;
 const saved=savedLogin();
 if(!saved)return;
 loginInFlight=true;authMode='resume';if(tab==='prof')drawProf();
 try{
  const {state}=await verifyAdmin(saved.key);
  if(!sameLogin(saved,savedLogin())){clearAdmin('Сохранённый вход завершён. Войдите снова.',false);return}
  openAdmin(saved.key,state,saved);
 }catch(e){
  if(e.invalidLogin&&sameLogin(saved,savedLogin()))forgetLogin();
  clearAdmin(e.message,false);
 }finally{loginInFlight=false}
}
async function readGitState(key){
 const file=await github(contentsPath+'?ref='+stateBranch,key);
 if(!file||file.encoding!=='base64'||typeof file.sha!=='string'||typeof file.content!=='string')throw new Error('Не удалось прочитать файл каталога в GitHub.');
 let state;
 try{state=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(file.content),c=>c.charCodeAt(0))))}
 catch(e){throw new Error('Файл каталога в GitHub повреждён. Изменения не записаны.')}
 return {sha:file.sha,state:readState(state)};
}
function encode(bytes){
 let raw='';for(let i=0;i<bytes.length;i+=0x4000)raw+=String.fromCharCode.apply(null,bytes.subarray(i,i+0x4000));
 return btoa(raw);
}
function notice(text){amsg=text;if($('a_notice'))$('a_notice').textContent=text}
async function changeCatalog(edit,success,onSaved,{notify=notice,redrawProfile=true}={}){
 if(!admin||!ownerKey||busy||!checkSavedSession())return;
 const key=ownerKey;
 busy=true;notify('Записываем изменения в GitHub…');
 if(redrawProfile&&$('a_msg'))$('a_msg').textContent='';
 try{
  const {sha,state}=await readGitState(key);
  if(!admin||ownerKey!==key||!checkSavedSession())return;
  if(edit(state.channels)===false){
   showState(state);
   if(onSaved)onSaved();
   notify(success);
   return;
  }
  state.revision++;
  readState(state);
  const bytes=new TextEncoder().encode(JSON.stringify(state,null,2)+'\n');
  if(bytes.length>950000)throw new Error('Каталог достиг лимита файла GitHub. Уменьшите число аватарок перед новой записью.');
  const did=await github(contentsPath,key,{message:success,content:encode(bytes),sha,branch:stateBranch});
  if(!did||!did.commit||!did.commit.sha)throw new Error('GitHub не подтвердил запись. Обновите список перед повтором.');
  if(!admin||ownerKey!==key){refreshCatalog();return}
  if(onSaved)onSaved();
  notify(success);showState(state);
  if(redrawProfile&&tab==='prof')drawProf();
 }catch(e){
  if(admin&&ownerKey===key){
   if(e.invalidLogin)clearAdmin(e.message);
   else{notify(e.message);refreshCatalog()}
  }
 }finally{busy=false}
}
function refreshVisible(){if(!document.hidden){checkSavedSession();refreshCatalog()}}
refreshCatalog();
savedLogin(); // Discard an expired saved key even if the visitor does not open the profile.
setInterval(refreshVisible,20000);
window.addEventListener('focus',refreshVisible);
document.addEventListener('visibilitychange',refreshVisible);
window.addEventListener('storage',e=>{if(e.key===rememberStorage||e.key===null)checkSavedSession()});
