const vm=require('node:vm'),fs=require('node:fs'),assert=require('node:assert/strict');
const source=fs.readFileSync(__dirname+'/cloud-sync.js','utf8');
const docs=new Map(),watchers=new Set();
const clone=v=>JSON.parse(JSON.stringify(v)),sleep=n=>new Promise(r=>setTimeout(r,n));
function notify(){for(const w of watchers)queueMicrotask(w)}
class Element{constructor(){this.children=[];this.hidden=false;this.disabled=false;this.textContent=''}append(...x){this.children.push(...x)}replaceChildren(...x){this.children=x}}
async function device(uid,guestEntries=[],configured=true){
 const nodes=new Map(),events=new Map(),store=new Map(),navigator={onLine:true},defaults=()=>({goal:2000}),guest={entries:clone(guestEntries),settings:defaults()};
 const document={querySelector:id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id)},createElement:()=>new Element(),addEventListener(){}};
 const localStorage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
 const auth={user:null,cb:null};let displayed=clone(guest),controller,active=false;
 const globals={document,localStorage,navigator,crypto,TextEncoder,setTimeout,clearTimeout,console,confirm:()=>true,isSecureContext:true,DAILY_DRINKS_FIREBASE:configured?{apiKey:'x',authDomain:'x',projectId:'x',appId:'x'}:null,addEventListener:(k,fn)=>events.set(k,fn)};
 globals.window=globals;
 const ctx=vm.createContext(globals);
 const mock={
  initializeApp:x=>x,getAuth:()=>auth,getFirestore:()=>({}),
  onAuthStateChanged:(a,cb)=>{a.cb=cb;queueMicrotask(()=>cb(a.user))},
  GoogleAuthProvider:class{setCustomParameters(){}},
  signInWithPopup:async a=>{a.user={uid,email:uid+'@example.com'};await a.cb(a.user);return {user:a.user}},
  signOut:async a=>{a.user=null;await a.cb(null)},
  doc:(db,...parts)=>parts.join('/'),collection:(db,...parts)=>parts.join('/'),
  onSnapshot:(col,opt,fn)=>{
   const w=()=>{if(navigator.onLine)fn({metadata:{fromCache:false,hasPendingWrites:false},docs:[...docs].filter(([k])=>k.startsWith(col+'/')).map(([,v])=>({data:()=>clone(v)}))})};
   watchers.add(w);queueMicrotask(w);return ()=>watchers.delete(w);
  },
  getDocFromServer:async r=>({exists:()=>docs.has(r),data:()=>clone(docs.get(r))}),
  runTransaction:async(db,cb)=>{
   for(let i=0;i<5;i++){
    if(!navigator.onLine)throw Error('offline');
    const reads=new Map(),writes=new Map();
    const out=await cb({get:async r=>{const v=docs.get(r);reads.set(r,v?.rev||0);return {exists:()=>!!v,data:()=>clone(v)}},set:(r,v)=>writes.set(r,clone(v))});
    if([...reads].some(([k,r])=>(docs.get(k)?.rev||0)!==r))continue;
    for(const [k,v] of writes)docs.set(k,v);
    if(writes.size)notify();return out;
   }
   throw Error('contention');
  }
 };
 const module=new vm.SyntheticModule(Object.keys(mock),function(){for(const [k,v] of Object.entries(mock))this.setExport(k,v)},{context:ctx});
 await module.link(()=>{});await module.evaluate();
 vm.runInContext(source,ctx,{importModuleDynamically:async()=>module});
 controller=globals.DailyCloud.create({defaults,validRecord:e=>e&&typeof e.id==='string',normalizeSettings:x=>clone(x),guest:()=>clone(guest),toast(){},apply:(entries,settings)=>{displayed=clone({entries,settings})},applyGuest:()=>{displayed=clone(guest)}});
 await controller.start();
 const node=id=>document.querySelector(id);
 return {
  get records(){return displayed.entries},get settings(){return displayed.settings},get status(){return node('#syncStatus').textContent},get conflicts(){return node('#syncConflicts').children},get active(){return controller.active()},
  get loginDisabled(){return node('#syncLogin').disabled},get storage(){return store},
  async login(){await node('#syncLogin').onclick()},async logout(){await node('#syncLogout').onclick()},
  save(entries,settings=displayed.settings){assert(controller.persist(entries,settings));displayed=clone({entries,settings})},
  offline(){navigator.onLine=false;events.get('offline')?.()},online(){navigator.onLine=true;notify();events.get('online')?.()},
  async resolve(choice){const c=node('#syncConflicts').children[0];await c.children.at(-1).children[choice==='local'?0:1].onclick()},
  async sync(){node('#syncNow').onclick()}
 };
}
async function wait(fn,label){for(let i=0;i<120;i++){if(fn())return;await sleep(50)}throw Error('timeout: '+label)}
const rec=(id,ml)=>({id,name:id,ml,mg:0,memo:'',at:'2026-12-25T10:00'});
(async()=>{
 const guest=await device('guest',[rec('before',200)],false);assert(guest.loginDisabled);assert(!guest.active);assert.equal(guest.records.length,1);
 const a=await device('same',[rec('before',200)]),b=await device('same'),c=await device('other');
 await a.login();await wait(()=>docs.size===1,'initial merge');
 await b.login();await wait(()=>b.records.length===1,'same-account pull');
 await c.login();assert.equal(c.records.length,0);
 a.save([...a.records,rec('pc',250)]);b.save([...b.records,rec('iphone',300)]);
 await wait(()=>a.records.length===3&&b.records.length===3,'disjoint merges');assert.equal(c.records.length,0);
 b.offline();b.save(b.records.map(x=>x.id==='pc'?rec('pc',480):x));a.save(a.records.map(x=>x.id==='pc'?rec('pc',350):x));
 await wait(()=>[...docs.values()].some(x=>!x.deleted&&JSON.parse(x.payload).id==='pc'&&JSON.parse(x.payload).ml===350),'remote edit');
 b.online();await wait(()=>b.conflicts.length===1,'conflict');await b.resolve('local');
 await wait(()=>a.records.find(x=>x.id==='pc')?.ml===480&&b.conflicts.length===0,'local conflict resolution');
 b.offline();b.save(b.records.map(x=>x.id==='pc'?rec('pc',510):x));a.save(a.records.filter(x=>x.id!=='pc'));
 await wait(()=>[...docs.values()].some(x=>x.key==='record:pc'&&x.deleted),'delete marker');
 b.online();await wait(()=>b.conflicts.length===1,'delete-versus-edit');await b.resolve('cloud');await wait(()=>b.records.length===2,'choose deletion');
 a.save(a.records,{goal:1500});await wait(()=>b.settings.goal===1500,'settings sync');
 await a.logout();assert.equal(a.records.length,1);assert(!a.active);assert.equal(a.records[0].id,'before');
 await c.logout();await b.logout();
 console.log('PASS: disabled cloud mode, account separation, opt-in migration, two-device merge, offline edits, conflicting edit resolution both ways, tombstone, settings and logout.');
})().catch(e=>{console.error(e);process.exitCode=1});
