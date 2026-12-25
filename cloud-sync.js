/* Account-scoped local workspace + revision-aware Firestore sync. No credential is stored here. */
(function(global){
'use strict';
const PREFIX='daily-drinks-cloud-v1:', ACTIVE=PREFIX+'active';
const clone=x=>JSON.parse(JSON.stringify(x));
const canonical=x=>JSON.stringify(x,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const read=(k,fb)=>{try{return JSON.parse(localStorage.getItem(k))??fb}catch{return fb}};
const write=(k,v)=>localStorage.setItem(k,JSON.stringify(v));
const keyFor=uid=>PREFIX+uid;
const itemKey=id=>'record:'+id;
const isRecord=k=>k.startsWith('record:');
const hex=buf=>Array.from(new Uint8Array(buf),b=>b.toString(16).padStart(2,'0')).join('');
const hash=async text=>hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)));
const digest=async data=>data===null?null:hash(canonical(data));
const revOf=x=>x?.rev||0;
const equal=(a,b)=>canonical(a)===canonical(b);
// A baseline records the last cloud revision accepted by this device (including tombstones).
// Resolve by value, never device clock, and do not overwrite a concurrently edited remote record.
function decide(localHash,base,remoteHash,remoteRev,hasLocal){
  if(localHash===remoteHash)return 'agree';
  if(!base){
    if(!remoteRev)return hasLocal?'push':'agree';
    if(!hasLocal)return 'pull';
    return 'conflict';
  }
  const localChanged=localHash!==base.hash;
  const remoteChanged=remoteRev!==base.rev || remoteHash!==base.hash;
  if(!localChanged)return 'pull';
  if(!remoteChanged)return 'push';
  return 'conflict';
}
function create(api){
  let sdk, auth, db, user, state, stopWatch, timer, epoch=0, busy=false, again=false;
  let requestLogin=false, remoteReady=false, remote=new Map(), conflicts=new Map(), failure='', last='';
  let ready=false, sdkUnavailable=false, logoutBusy=false, initialConfig=global.DAILY_DRINKS_FIREBASE;
  const status=document.querySelector('#syncStatus'), login=document.querySelector('#syncLogin'),
    now=document.querySelector('#syncNow'), logout=document.querySelector('#syncLogout'),
    importGuest=document.querySelector('#syncImportGuest'), conflictList=document.querySelector('#syncConflicts'),
    account=document.querySelector('#syncAccount'), mode=document.querySelector('#syncMode');
  const configured=!!(initialConfig&&initialConfig.apiKey&&initialConfig.authDomain&&initialConfig.projectId&&initialConfig.appId);
  const active=()=>!!user;
  const fresh=()=>({entries:[],settings:api.defaults(),base:{},last:''});
  function normalizeState(raw){
    let s=fresh();
    if(raw&&Array.isArray(raw.entries))s.entries=raw.entries.filter(api.validRecord);
    if(raw?.settings)s.settings=api.normalizeSettings(raw.settings);
    if(raw?.base&&typeof raw.base==='object')s.base=raw.base;
    if(typeof raw?.last==='string')s.last=raw.last;
    return s;
  }
  function persist(nextEntries,nextSettings){
    if(!user)return false;
    try{
      if(!nextEntries.every(api.validRecord)||new Set(nextEntries.map(e=>e.id)).size!==nextEntries.length)throw Error('동기화할 수 없는 기록 형식 또는 중복 ID');
      const next={...state,entries:clone(nextEntries),settings:clone(nextSettings)};
      commit(next);
      schedule(900);paint();return true;
    }catch(e){failure='기기 저장 실패 · 다른 탭의 변경 또는 저장 공간을 확인하세요.';paint();api.toast(failure);return false}
  }
  function commit(next){
    const key=keyFor(user.uid),disk=read(key,null);
    if(disk&&!equal(disk,state))throw Error('다른 탭에서 데이터가 변경되었습니다.');
    write(key,next);state=next;
  }
  function lookup(k,s=state){
    if(k==='settings')return s.settings;
    return s.entries.find(e=>itemKey(e.id)===k)||null;
  }
  function withValue(s,k,p){
    if(k==='settings')return {...s,settings:p===null?api.defaults():api.normalizeSettings(p)};
    const entries=s.entries.filter(e=>itemKey(e.id)!==k);
    if(p!==null)entries.push(clone(p));
    return {...s,entries};
  }
  function snapshotKeys(s){return new Set(['settings',...s.entries.map(e=>itemKey(e.id)),...Object.keys(s.base),...remote.keys()])}
  function paint(){
    account.textContent=user?(user.email||user.displayName||'Google 계정'):'기기 저장 모드';
    mode.textContent=user?'Google 계정 연결됨':'로그인 없이 사용 중';
    login.hidden=!!user;login.disabled=!ready||logoutBusy;
    now.hidden=logout.hidden=importGuest.hidden=!user;
    now.disabled=logoutBusy||busy;logout.disabled=logoutBusy;importGuest.disabled=logoutBusy;
    if(!configured)status.textContent='Google 동기화는 서비스 초기 설정 후 사용할 수 있습니다. 기존 기록·JSON 백업은 그대로 이용하세요.';
    else if(sdkUnavailable)status.textContent='Google 연결을 시작할 수 없습니다. 인터넷 연결을 확인하고 페이지를 다시 여세요.';
    else if(!user)status.textContent=failure||'Google로 연결하면 같은 계정의 PC·아이폰 기록을 동기화합니다. 로그인하지 않아도 사용할 수 있습니다.';
    else if(failure)status.textContent=failure;
    else if(!navigator.onLine)status.textContent='오프라인 · 이 기기에 저장 중, 온라인 연결 후 동기화합니다.';
    else if(busy||!remoteReady)status.textContent='동기화 확인 중…';
    else if(conflicts.size)status.textContent='동시에 변경된 항목 '+conflicts.size+'건 · 아래에서 유지할 내용을 선택하세요.';
    else status.textContent=last?'마지막 동기화: '+new Date(last).toLocaleString('ko-KR'):'동기화 대기 중';
    conflictList.replaceChildren();
    for(const [k,c] of conflicts){
      const row=document.createElement('div');row.className='sync-conflict';
      const name=document.createElement('div');name.textContent=k==='settings'?'설정 변경 충돌':(c.local?.name||c.remote?.value?.name||'음용 기록')+' · '+(c.local?.at||c.remote?.value?.at||'').replace('T',' ');
      row.append(name);
      const describe=p=>p===null?'삭제됨':k==='settings'?('음료 목표 '+p.goal+'mL / 카페인 '+p.limit+'mg · 취침 '+p.bedtime+' · 빠른 기록 '+(p.favorites?.length||0)+'개 · 몸 그림 '+({male:'남성',female:'여성',photo:'사진'}[p.body]||'기본')+' · 알림 '+(p.alarm?.enabled?'사용':'꺼짐')):(p.name+' '+p.ml+'mL / 카페인 '+p.mg+'mg'+(p.memo?' · '+p.memo:''));
      for(const [label,p] of [['이 기기',c.local],['클라우드',c.remote?.value??null]]){const d=document.createElement('small');d.textContent=label+': '+describe(p);row.append(d)}
      const buttons=document.createElement('div');buttons.className='flex';
      for(const [label,choice] of [['이 기기 유지','local'],['클라우드 유지','cloud']]){
        const b=document.createElement('button');b.type='button';b.textContent=label;b.disabled=busy||logoutBusy||!navigator.onLine;b.onclick=()=>resolve(k,c,choice);buttons.append(b);
      }
      row.append(buttons);conflictList.append(row);
    }
  }
  function schedule(ms=200){
    if(!user||!remoteReady||logoutBusy)return;
    clearTimeout(timer);timer=setTimeout(sync,ms);
  }
  function resetRemote(){
    clearTimeout(timer);stopWatch?.();stopWatch=null;remoteReady=false;remote=new Map();conflicts=new Map();busy=false;again=false;
  }
  async function openUser(u){
    const token=++epoch;resetRemote();user=u;failure='';
    const stored=read(keyFor(u.uid),null);
    state=normalizeState(stored);
    try{write(keyFor(u.uid),state);write(ACTIVE,u.uid)}catch(e){failure='계정 기록을 기기에 저장할 수 없습니다.';user=null;state=null;paint();return}
    last=state.last;
    api.apply(state.entries,state.settings,true);
    paint();
    if(!stored&&requestLogin===true&&api.guest().entries.length&&confirm('이 기기에 로그인 없이 저장했던 음용 기록을 현재 Google 계정에 가져올까요? 기존 기기 기록은 별도로 보존됩니다.'))mergeGuest();
    if(token!==epoch||!user)return;
    watch();
  }
  function closeUser(){
    epoch++;resetRemote();user=null;state=null;last='';failure='';api.applyGuest();paint();
  }
  function mergeGuest(){
    if(!user)return;
    const guest=api.guest(),existing=new Map(state.entries.map(e=>[e.id,e]));let added=0;
    for(const e of guest.entries.filter(api.validRecord)){if(!existing.has(e.id)){existing.set(e.id,e);added++}}
    const importedSettings=confirm('비로그인 상태의 목표, 빠른 기록, 몸 그림, 알림 설정도 가져올까요? 기존 계정의 설정을 이 기기의 설정으로 변경합니다.')?api.normalizeSettings(guest.settings):state.settings;
    if(persist([...existing.values()],importedSettings)){
      api.apply(state.entries,state.settings,false);api.toast(added+'건 가져왔습니다. 같은 기록 ID는 추가하지 않았습니다.');
    }
  }
  const ref=async k=>sdk.doc(db,'dailyDrinksUsers',user.uid,'items',await hash(k));
  function decode(d){
    const x=d.data();
    if(!x||typeof x.key!=='string'||!Number.isSafeInteger(x.rev)||x.rev<1||typeof x.deleted!=='boolean')throw Error('클라우드 자료 형식 오류');
    const value=x.deleted?null:JSON.parse(x.payload);
    if(x.key==='settings'){
      if(x.deleted||!value||typeof value!=='object'||Array.isArray(value))throw Error('클라우드 설정 형식 오류');
    } else if(!isRecord(x.key)||(!x.deleted&&(!api.validRecord(value)||itemKey(value.id)!==x.key)))throw Error('클라우드 기록 형식 오류');
    return {key:x.key,rev:x.rev,value};
  }
  function watch(){
    if(!user||!sdk||!db)return;
    stopWatch?.();remoteReady=false;
    const ticket=epoch;
    stopWatch=sdk.onSnapshot(sdk.collection(db,'dailyDrinksUsers',user.uid,'items'),{includeMetadataChanges:true},snap=>{
      if(ticket!==epoch||snap.metadata.fromCache||snap.metadata.hasPendingWrites)return;
      try{
        const next=new Map();
        snap.docs.forEach(d=>{const x=decode(d);next.set(x.key,x)});
        // Retain newer confirmed transaction revisions if a listener snapshot arrives out of order.
        for(const [k,v] of remote)if(revOf(next.get(k))<v.rev)next.set(k,v);
        remote=next;remoteReady=true;failure='';schedule();paint();
      }catch(e){failure='클라우드 데이터 확인 실패: '+e.message;paint()}
    },err=>{if(ticket!==epoch)return;remoteReady=false;failure=errorText(err);paint()});
  }
  function errorText(e){
    if(e?.message?.includes('자료가 너무 큽니다'))return e.message;
    if(e?.message?.includes('다른 탭'))return '다른 탭에서 수정되었습니다. 최신 데이터를 확인한 뒤 다시 동기화하세요.';
    if(e?.code==='permission-denied'||e?.code==='firestore/permission-denied')return '접근 권한을 확인할 수 없습니다. 서비스 초기 설정을 확인하세요.';
    if(e?.code==='auth/unauthorized-domain')return '이 웹사이트가 Google 로그인 허용 도메인에 등록되지 않았습니다.';
    if(e?.code==='auth/popup-blocked'||e?.code==='auth/popup-closed-by-user')return '로그인 창이 차단되었거나 닫혔습니다. Chrome 또는 Safari에서 다시 시도하세요.';
    return '동기화 연결 실패 · 기기에 기록을 보존했습니다. 인터넷 연결 후 다시 시도하세요.';
  }
  async function cas(k,value,expected,ticket){
    const itemRef=await ref(k);
    const payload=value===null?null:canonical(value);
    if(payload!==null&&new TextEncoder().encode(payload).length>850000)throw Error('자료가 너무 큽니다. JSON 파일로 보관하세요.');
    const result=await sdk.runTransaction(db,async tx=>{
      if(ticket!==epoch||!user)throw Error('account changed');
      const doc=await tx.get(itemRef);
      const actual=doc.exists()?decode(doc):null;
      if(revOf(actual)!==expected)return {changed:true,actual};
      if(actual&&equal(actual.value,value))return {changed:false,actual};
      if(!actual&&value===null)return {changed:false,actual:null};
      const next={key:k,rev:expected+1,value};
      tx.set(itemRef,{key:k,rev:next.rev,deleted:value===null,payload});
      return {changed:false,actual:next};
    });
    return result;
  }
  function rememberRemote(k,r){
    if(r&&revOf(remote.get(k))<=r.rev)remote.set(k,r);
  }
  async function baseline(k,r,ticket,applyValue,expectedLocal){
    const h=await digest(r?.value??null);
    if(ticket!==epoch||!user)return false;
    if(applyValue&&!equal(lookup(k),expectedLocal))return false; // do not erase a local edit made mid-flight
    const next=applyValue?withValue(state,k,r?.value??null):{...state};
    next.base={...state.base,[k]:{rev:revOf(r),hash:h}};
    commit(next);
    if(applyValue)api.apply(state.entries,state.settings,false);
    return true;
  }
  async function sync(){
    if(!user||!remoteReady||!navigator.onLine||logoutBusy)return;
    if(busy){again=true;return}
    const ticket=epoch;busy=true;failure='';paint();
    let hadError=false;const started=state,pulls=[];
    try{
      for(const k of snapshotKeys(state)){
        if(ticket!==epoch||logoutBusy)return;
        const local=clone(lookup(k)),base=state.base[k],r=remote.get(k)||null;
        // Settings default on an unused device are not changes to a cloud account.
        const implicit=k==='settings'&&!base&&equal(local,api.defaults());
        const localHash=await digest(local),rh=await digest(r?.value??null);
        if(ticket!==epoch||!user)return;
        const action=implicit?(r?'pull':'skip'):decide(localHash,base,rh,revOf(r),local!==null);
        if(action==='skip'){conflicts.delete(k);continue}
        if(action==='agree'){
          if(!base||base.hash!==rh||base.rev!==revOf(r))await baseline(k,r,ticket,false,local);
          conflicts.delete(k);continue;
        }
        if(action==='pull'){pulls.push({k,r,local,h:rh});continue}
        if(action==='conflict'){conflicts.set(k,{local,remote:r});continue}
        const result=await cas(k,local,revOf(r),ticket);
        if(ticket!==epoch||!user)return;
        rememberRemote(k,result.actual);
        if(result.changed){again=true;continue}
        await baseline(k,result.actual,ticket,false,local);conflicts.delete(k);
      }
      if(ticket!==epoch||!user)return;
      if(pulls.length){
        let next=state,changed=false;
        // Incorporate server changes in one local write and one UI refresh.
        for(const {k,r,local,h} of pulls){
          if(!equal(lookup(k),local)||revOf(remote.get(k))!==revOf(r)){again=true;continue}
          next=withValue(next,k,r?.value??null);
          next.base={...next.base,[k]:{rev:revOf(r),hash:h}};
          conflicts.delete(k);changed=true;
        }
        if(changed){commit(next);api.apply(state.entries,state.settings,false)}
      }
      if(!conflicts.size){last=new Date().toISOString();if(state!==started||!state.last)commit({...state,last})}
    }catch(err){if(ticket===epoch){hadError=true;failure=errorText(err);console.warn('sync failed',err?.code||err?.message)}}
    finally{if(ticket===epoch){busy=false;paint();if(again){again=false;if(!hadError)schedule(200)}}}
  }
  async function resolve(k,c,choice){
    if(!user||busy||!remoteReady||logoutBusy||!navigator.onLine)return;
    if(!equal(lookup(k),c.local)||revOf(remote.get(k))!==revOf(c.remote)){schedule(0);return}
    const ticket=epoch;busy=true;paint();
    try{
      if(choice==='cloud'){
        const latest=await sdk.getDocFromServer(await ref(k));
        if(ticket!==epoch||!user)return;
        const r=latest.exists()?decode(latest):null;
        rememberRemote(k,r);
        if(revOf(r)!==revOf(c.remote)){again=true;return}
        if(await baseline(k,r,ticket,true,c.local))conflicts.delete(k);
      }else{
        const result=await cas(k,c.local,revOf(c.remote),ticket);
        if(ticket!==epoch||!user)return;
        rememberRemote(k,result.actual);
        if(!result.changed){await baseline(k,result.actual,ticket,false,c.local);conflicts.delete(k)}
      }
    }catch(e){if(ticket===epoch)failure=errorText(e)}
    finally{if(ticket===epoch){busy=false;paint();schedule(0)}}
  }
  async function start(){
    paint();
    if(!configured)return;
    if(!global.isSecureContext){sdkUnavailable=true;paint();return}
    try{
      const base='https://www.gstatic.com/firebasejs/11.10.0/';
      const [app,a,f]=await Promise.all([import(base+'firebase-app.js'),import(base+'firebase-auth.js'),import(base+'firebase-firestore.js')]);
      sdk={...app,...a,...f};const instance=sdk.initializeApp(initialConfig);
      auth=sdk.getAuth(instance);db=sdk.getFirestore(instance);
      sdk.onAuthStateChanged(auth,async u=>{
        if(logoutBusy)return;
        if(!u){if(user)closeUser();ready=true;paint();return}
        const marker=read(ACTIVE,null);
        if(u.uid===user?.uid)return;
        if(user)closeUser();
        if(marker===u.uid||requestLogin){
          await openUser(u);requestLogin=false;
        }
        ready=true;paint();
      });
    }catch(e){sdkUnavailable=true;paint()}
  }
  login.onclick=async()=>{
    if(!ready||user||logoutBusy)return;
    failure='';requestLogin=true;login.disabled=true;
    try{
      const provider=new sdk.GoogleAuthProvider();provider.setCustomParameters({prompt:'select_account'});
      const result=await sdk.signInWithPopup(auth,provider);
      if(!user&&result.user){await openUser(result.user)}
    }catch(e){failure=errorText(e)}
    finally{requestLogin=false;paint()}
  };
  logout.onclick=async()=>{
    if(!user||logoutBusy)return;
    if(!confirm('Google 연결을 해제하고 기기 저장 모드로 돌아갈까요? 동기화되지 않은 계정 기록은 이 브라우저에 남아 같은 계정으로 다시 연결하면 동기화됩니다.'))return;
    logoutBusy=true;paint();
    try{await sdk.signOut(auth);localStorage.removeItem(ACTIVE);closeUser()}
    catch(e){failure=errorText(e)}
    finally{logoutBusy=false;paint()}
  };
  now.onclick=()=>{failure='';if(!remoteReady)watch();else schedule(0);paint()};
  importGuest.onclick=()=>{if(confirm('이 기기의 비로그인 음용 기록을 현재 Google 계정에 병합할까요? 같은 ID는 건너뜁니다.'))mergeGuest()};
  global.addEventListener('online',()=>{if(user){if(!remoteReady)watch();else schedule(0)}paint()});
  global.addEventListener('offline',paint);
  global.addEventListener('focus',()=>{if(user&&remoteReady)schedule(50)});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&user&&remoteReady)schedule(50)});
  // A second tab may change account state or data. Never display another account's cached data.
  global.addEventListener('storage',e=>{
    if(e.key===ACTIVE&&user&&read(ACTIVE,null)!==user.uid){closeUser();return}
    if(user&&e.key===keyFor(user.uid)&&e.newValue){
      const next=normalizeState(read(keyFor(user.uid),null));
      if(!equal(state,next)){epoch++;const keep=user;resetRemote();user=keep;state=next;last=state.last;api.apply(state.entries,state.settings,false);watch();paint()}
    }
  });
  return {start,active,persist,localKey:suffix=>user?keyFor(user.uid)+':'+suffix:'daily-drinks-'+suffix};
}
global.DailyCloud={create,decide,canonical};
})(typeof window!=='undefined'?window:globalThis);
