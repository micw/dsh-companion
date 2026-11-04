import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
for (const deepLink of ['', '?runtime=r&session=s', '?runtime=missing&session=missing']) test(`mocked shell login, DTO, safe deep link, read-only reconnect and drafts: ${deepLink}`, async () => {
  const html = await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const built = await build({entryPoints:[new URL('../src/main.ts',import.meta.url).pathname],bundle:true,write:false,format:'iife',loader:{'.css':'empty'}});
  const dom = new JSDOM(html,{url:`https://gateway.example.com/dsh/${deepLink}`,runScripts:'outside-only'});
  const w = dom.window; let authenticated = false; const urls: string[] = []; const requests: any[] = []; let socket: any;
  class MockSocket extends w.EventTarget {
    static OPEN = 1; readyState = 0;
    constructor(url: string) { super(); urls.push(url); socket = this; queueMicrotask(()=>{this.readyState=1;this.dispatchEvent(new w.Event('open'));}); }
    send(raw: string) { const frame=JSON.parse(raw); requests.push(frame);
      if (frame.operation === 'session.send') return;
      if (frame.operation === 'session.attach') { this.emit({type:'event',runtimeId:'r',channelId:frame.payload.channelId,event:{type:'reset',args:[]}}); this.emit({type:'event',runtimeId:'r',channelId:frame.payload.channelId,event:{type:'history',args:['assistant','fixture transcript']}}); }
      this.emit({type:'response',id:frame.id,ok:true,result:frame.operation==='sessions.list'?{sessions:[{sessionId:'s',title:'Fixture',running:false}]}:{}});
    }
    emit(frame: any) { this.dispatchEvent(new w.MessageEvent('message',{data:JSON.stringify(frame)})); }
    close() { this.readyState=3;this.dispatchEvent(new w.Event('close')); }
  }
  Object.assign(w,{WebSocket:MockSocket,fetch:async (url: string,init?: any)=>{
    urls.push(url);
    if (url==='./api/login') { assert.equal(JSON.parse(init.body).token,'shared-token'); authenticated=true; return {ok:true}; }
    if (url==='./api/me') return {ok:authenticated,json:async()=>({csrfToken:'csrf'})};
    return {ok:true,json:async()=>({runtimes:[{runtimeId:'r',name:'Fixture runtime'}]})};
  }});
  w.eval(built.outputFiles[0].text); await flush();
  const doc=w.document, token=doc.getElementById('token') as HTMLInputElement;
  token.value='shared-token'; doc.getElementById('login')!.dispatchEvent(new w.Event('submit',{cancelable:true})); assert.equal(token.value,''); await flush();
  assert.ok(urls.includes('wss://gateway.example.com/dsh/client'));
  const runtime=doc.getElementById('runtime') as HTMLSelectElement, session=doc.getElementById('session') as HTMLSelectElement;
  if (deepLink === '?runtime=r&session=s') { assert.equal(runtime.value,'r'); assert.equal(session.value,'s'); assert.equal(requests.filter(x=>x.operation==='session.attach').length,1); }
  else { assert.equal(requests.length,0,'unknown or absent links do not attach or run commands'); (doc.querySelector('[data-runtime-id="r"]') as HTMLButtonElement).click(); await flush(); (doc.querySelector('[data-session-id="s"]') as HTMLButtonElement).click(); await flush(); }
  assert.match(session.options[1].textContent!,/Fixture.*Unknown directory/);
  assert.match(doc.getElementById('chat')!.textContent!,/fixture transcript/);
  const composer=doc.getElementById('composer') as HTMLTextAreaElement; composer.value='unsent'; composer.dispatchEvent(new w.Event('input'));
  const beforeFilter=requests.length, filter=doc.getElementById('session-filter') as HTMLInputElement;
  filter.value='not found'; filter.dispatchEvent(new w.Event('input')); await flush();
  assert.equal(requests.length,beforeFilter,'filtering issues no reads or mutations'); assert.equal(session.value,'s'); assert.equal(composer.value,'unsent');
  filter.value=''; filter.dispatchEvent(new w.Event('input'));
  (doc.getElementById('send') as HTMLButtonElement).click(); await flush(); const first=requests.at(-1); assert.equal(first.operation,'session.send'); socket.close(); await flush(); assert.equal(composer.value,'unsent');
  (doc.getElementById('reconnect') as HTMLButtonElement).click(); await flush();
  assert.equal(requests.filter(x=>x.operation==='session.send').length,1,'reconnect does not replay mutations');
  assert.equal(session.value,'s'); assert.equal(composer.value,'unsent');
  assert.equal(requests.filter(x=>x.operation==='session.attach').length,2,'explicit reconnect restores read-only attach');
  socket.emit({type:'runtimes',runtimes:[]}); await flush(); assert.equal(runtime.value,'');
  socket.emit({type:'runtimes',runtimes:[{runtimeId:'r',name:'Fixture runtime'}]}); await flush();
  assert.equal(runtime.value,'r'); assert.equal(session.value,'s'); assert.equal(composer.value,'unsent');
  assert.equal(requests.filter(x=>x.operation==='session.send').length,1,'runtime reappearance does not replay sends');
  (doc.getElementById('send') as HTMLButtonElement).click(); await flush(); const second=requests.at(-1);
  socket.emit({type:'response',id:second.id,ok:true,result:{requestId:'accepted'}}); await flush(); assert.equal(composer.value,'');
  dom.window.close();
});
