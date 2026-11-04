import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
const flush = async () => { for (let i=0;i<12;i++) await new Promise<void>(r=>setImmediate(r)); };
async function shell() {
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const built=await build({entryPoints:[new URL('../src/main.ts',import.meta.url).pathname],bundle:true,write:false,format:'iife',loader:{'.css':'empty'}});
  const dom=new JSDOM(html,{url:'https://gateway.example/dsh/?runtime=r&session=s',runScripts:'outside-only'}),w=dom.window;
  let online=true, visible=true, httpStatus=200, meCalls=0;
  Object.defineProperty(w.navigator,'onLine',{get:()=>online});
  Object.defineProperty(w.document,'visibilityState',{get:()=>visible?'visible':'hidden'});
  Object.defineProperty(w,'sessionStorage',{get:()=>{throw new Error('Denied');}});
  const timers=new Map<number,{fn:()=>void;ms:number}>(); let timerId=0;
  w.setTimeout=((fn:()=>void,ms:number)=>{timers.set(++timerId,{fn,ms});return timerId;}) as any;
  w.clearTimeout=((id:number)=>timers.delete(id)) as any;
  const requests:any[]=[],sockets:any[]=[];
  class Socket extends w.EventTarget {
    static OPEN=1; readyState=0;
    constructor(){super();sockets.push(this);queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new w.Event('open'));});}
    send(raw:string){const f=JSON.parse(raw);requests.push(f);if(f.operation==='session.send')return;
      if(f.operation==='session.attach'){this.emit({type:'event',runtimeId:'r',channelId:f.payload.channelId,event:{type:'reset',args:[]}});this.emit({type:'event',runtimeId:'r',channelId:f.payload.channelId,event:{type:'history',args:['assistant','canonical transcript']}});}
      this.emit({type:'response',id:f.id,ok:true,result:f.operation==='sessions.list'?{sessions:[{sessionId:'s',title:'Session'}]}:{}});
    }
    emit(f:any){this.dispatchEvent(new w.MessageEvent('message',{data:JSON.stringify(f)}));}
    close(){this.readyState=3;this.dispatchEvent(new w.Event('close'));}
  }
  Object.assign(w,{WebSocket:Socket,fetch:async(url:string)=>{if(url==='./api/me')meCalls++;return {ok:httpStatus===200,status:httpStatus,json:async()=>url==='./api/me'?{csrfToken:'csrf'}:{runtimes:[{runtimeId:'r',name:'Runtime'}]}};}});
  w.eval(built.outputFiles[0].text);await flush();
  return {dom,w,requests,sockets,timers,setOnline:(v:boolean)=>online=v,setVisible:(v:boolean)=>visible=v,setStatus:(v:number)=>httpStatus=v,meCalls:()=>meCalls,
    tick:async()=>{const entry=[...timers].find(([,v])=>v.ms>=800&&v.ms<=30000);assert.ok(entry,'bounded retry exists');timers.delete(entry[0]);entry[1].fn();await flush();}};
}
test('automatic recovery is read-only, retains denied-storage drafts and fences late sends',async()=>{
  const s=await shell(),d=s.w.document,c=d.getElementById('composer') as HTMLTextAreaElement;
  c.value='original';c.dispatchEvent(new s.w.Event('input'));(d.getElementById('send') as HTMLButtonElement).click();await flush();
  const old=s.sockets[0],send=s.requests.at(-1);old.close();await flush();
  assert.match(d.getElementById('chat')!.textContent!,/canonical transcript/);assert.equal(c.value,'original');
  await s.tick();assert.equal(s.sockets.length,2);assert.equal(c.value,'original');
  assert.deepEqual(s.requests.slice(3).map(r=>r.operation),['sessions.list','session.attach']);
  c.value='new draft';c.dispatchEvent(new s.w.Event('input'));old.emit({type:'response',id:send.id,ok:true,result:{requestId:'late'}});await flush();assert.equal(c.value,'new draft');s.dom.window.close();
});
test('offline suspends retries; foreground replaces OPEN once and 503 never asks for tokens',async()=>{
  const s=await shell();s.setOnline(false);s.w.dispatchEvent(new s.w.Event('offline'));s.sockets[0].close();await flush();assert.equal(s.timers.size,0);
  s.setOnline(true);s.w.dispatchEvent(new s.w.Event('online'));s.w.dispatchEvent(new s.w.Event('pageshow'));await flush();assert.equal(s.sockets.length,2);
  const calls=s.meCalls();s.w.dispatchEvent(new s.w.Event('pageshow'));s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));await flush();assert.equal(s.sockets.length,3);assert.equal(s.meCalls(),calls+1);
  s.setStatus(503);s.w.dispatchEvent(new s.w.Event('pageshow'));await flush();assert.equal((s.w.document.getElementById('login') as HTMLElement).hidden,true);await s.tick();assert.equal((s.w.document.getElementById('login') as HTMLElement).hidden,true);
  s.setVisible(false);s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));assert.equal(s.timers.size,0);s.dom.window.close();
});
test('confirmed expiry stops retry and foreground recovery until explicit login or reconnect',async()=>{
  const s=await shell();s.setStatus(401);s.w.dispatchEvent(new s.w.Event('pageshow'));await flush();assert.equal((s.w.document.getElementById('login') as HTMLElement).hidden,false);assert.equal(s.timers.size,0);
  const calls=s.meCalls();s.w.dispatchEvent(new s.w.Event('online'));s.w.dispatchEvent(new s.w.Event('pageshow'));await flush();assert.equal(s.meCalls(),calls);s.dom.window.close();
});
