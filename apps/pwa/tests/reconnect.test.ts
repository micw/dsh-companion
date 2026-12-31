import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
const flush = async () => { for (let i=0;i<12;i++) await new Promise<void>(r=>setImmediate(r)); };
async function shell(snapshot: Record<string, unknown> = { sessions: [{ sessionId: 's', title: 'Session' }] }) {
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
    send(raw:string){const f=JSON.parse(raw);requests.push(f);if(f.operation==='session.send'||f.operation==='sessions.search')return;
      if(f.operation==='session.attach'){this.emit({type:'event',runtimeId:'r',channelId:f.payload.channelId,event:{type:'reset',args:[]}});this.emit({type:'event',runtimeId:'r',channelId:f.payload.channelId,event:{type:'history',args:['assistant','canonical transcript']}});}
      this.emit({type:'response',id:f.id,ok:true,result:f.operation==='sessions.list'?snapshot:{}});
    }
    emit(f:any){this.dispatchEvent(new w.MessageEvent('message',{data:JSON.stringify(f)}));}
    close(){this.readyState=3;this.dispatchEvent(new w.Event('close'));}
  }
  Object.assign(w,{WebSocket:Socket,fetch:async(url:string)=>{if(url==='./api/me')meCalls++;return {ok:httpStatus===200,status:httpStatus,json:async()=>url==='./api/me'?{csrfToken:'csrf'}:{runtimes:[{runtimeId:'r',name:'Runtime'}]}};}});
  w.eval(built.outputFiles[0].text);await flush();
  return {dom,w,requests,sockets,timers,setOnline:(v:boolean)=>online=v,setVisible:(v:boolean)=>visible=v,setStatus:(v:number)=>httpStatus=v,meCalls:()=>meCalls,
    tick:async()=>{const entry=[...timers].find(([,v])=>v.ms>=800&&v.ms<=30000);assert.ok(entry,'bounded retry exists');timers.delete(entry[0]);entry[1].fn();await flush();}};
}
test('mobile search merges local substrings with current indexed matches and refreshes on open and standby', async t => {
  const snapshot = { sessionSearch: true, sessions: [
    { sessionId: 's', title: 'Seglerhafen', cwd: '/git/Freifunk' },
    { sessionId: 'history', title: 'Other project', cwd: '/git/Other' },
  ] };
  const s = await shell(snapshot), d = s.w.document;
  t.after(() => s.w.close());
  Object.defineProperty(s.w, 'innerWidth', { value: 390 });
  const filter = d.getElementById('session-filter') as HTMLInputElement;
  const ids = () => [...d.querySelectorAll<HTMLElement>('#session-list button')].map(b => b.dataset.sessionId);
  const input = (value: string) => { filter.value = value; filter.dispatchEvent(new s.w.Event('input')); };
  const issue = () => {
    const timers = [...s.timers].filter(([, timer]) => timer.ms === 250);
    assert.equal(timers.length, 1);
    const [key, timer] = timers[0]!;
    s.timers.delete(key); timer.fn();
    const req = s.requests.at(-1);
    assert.equal(req.operation, 'sessions.search');
    return req.id;
  };
  const reply = async (id: string, items: unknown[], socket = s.sockets.at(-1)) => {
    socket.emit({ type: 'response', id, ok: true, result: { items, indexing: true, hasMore: true } }); await flush();
  };
  const hit = { sessionId: 'history', snippet: 'Kulki <img src=x>', titleMatch: false };
  snapshot.sessions.push({ sessionId: 'later', title: 'New chat', cwd: '/git/Latest' });
  d.getElementById('menu-toggle')!.click(); await flush();
  assert.deepEqual(ids(), ['s', 'history', 'later']);
  input(' GLERH '); assert.deepEqual(ids(), ['s']);
  input('REIFUN'); assert.deepEqual(ids(), ['s']);
  const stale = issue();
  input('kulki'); const first = issue();
  assert.equal(s.requests.at(-1).payload.query, 'kulki');
  assert.doesNotMatch(d.getElementById('session-list')!.textContent!, /No matching/);
  await reply(first, [hit, { ...hit, sessionId: 'absent' }]);
  await reply(stale, []);
  assert.deepEqual(ids(), ['history']);
  assert.equal(d.querySelector('#session-list small')?.textContent, 'Message: Kulki <img src=x>');
  assert.equal(d.querySelector('#session-list img'), null);
  assert.match(d.getElementById('session-count')!.textContent!, /Index updating.*More matches/);
  input('Freifunk'); await reply(issue(), [hit, { ...hit, sessionId: 's' }]);
  assert.deepEqual(ids(), ['s', 'history']);
  input('kulki'); const old = issue();
  assert.equal(s.requests.filter(r => r.operation === 'session.attach').length, 1);
  s.setVisible(false); d.dispatchEvent(new s.w.Event('visibilitychange'));
  s.setVisible(true); d.dispatchEvent(new s.w.Event('visibilitychange')); await flush();
  await reply(issue(), [{ ...hit, sessionId: 'later', titleMatch: true }]);
  await reply(old, [hit], s.sockets[0]);
  assert.deepEqual(ids(), ['later']);
  assert.match(d.querySelector('#session-list small')!.textContent!, /^Title:/);
  assert.equal((d.getElementById('session') as HTMLSelectElement).value, 's');
  input('segler'); await reply(issue(), [{ ...hit, snippet: 7 }]);
  assert.deepEqual(ids(), ['s']);
  assert.match(d.getElementById('session-count')!.textContent!, /unavailable/);
  input(''); assert.deepEqual(ids(), ['s', 'history', 'later']);
});

test('/goal is capability gated, never queued or replayed, and acknowledges only validated success', async () => {
  const s = await shell(), d = s.w.document, socket = s.sockets[0];
  const composer = d.getElementById('composer') as HTMLTextAreaElement;
  const channelId = s.requests.at(-1).payload.channelId;
  const submit = (text: string) => {
    composer.value = text;
    composer.dispatchEvent(new s.w.Event('input'));
    d.getElementById('send')!.click();
  };
  const sends = () => s.requests.filter(r => r.operation === 'session.send');
  const reply = async (result: unknown) => {
    socket.emit({ type: 'response', id: sends().at(-1).id, ok: true, result });
    await flush();
  };
  const message = d.getElementById('goal-message')!;
  submit('/goal');
  assert.match(message.textContent!, /unsupported/);
  assert.equal(composer.value, '/goal');
  socket.emit({ type: 'event', runtimeId: 'r', channelId, event: { type: 'remoteCapabilities', args: [{ goalCommand: true }] } });
  submit('!/goal clear');
  assert.equal(sends().length, 0);
  submit('  /goal\nobjective  ');
  assert.deepEqual(sends().at(-1).payload, { channelId, text: '/goal\nobjective', mode: 'goal' });
  await reply({ kind: 'error', text: 'Not available' });
  assert.equal(composer.value, '  /goal\nobjective  ');
  assert.match(message.textContent!, /Not available/);
  submit('/goal');
  await reply({ kind: 'success', text: 1 });
  assert.equal(composer.value, '/goal');
  assert.match(message.textContent!, /indeterminate/);
  submit('/goal');
  await reply({ kind: 'success', text: '<img src=x>\nDone' });
  assert.equal(composer.value, '');
  assert.equal(message.textContent, '<img src=x>\nDone');
  assert.equal(message.children.length, 0);
  assert.equal(d.getElementById('queue-preview')!.textContent, '');
  assert.doesNotMatch(d.getElementById('chat')!.textContent!, /Done/);
  d.getElementById('dismiss-goal')!.click();
  assert.equal(d.getElementById('goal-result')!.hidden, true);
  submit('/goals');
  assert.deepEqual(sends().at(-1).payload, { channelId, text: '/goals' });
  await reply({ requestId: 'regular' });
  submit('/goal pause');
  const count = sends().length;
  socket.close(); await flush(); await s.tick();
  assert.equal(composer.value, '/goal pause');
  submit('/goal pause');
  assert.match(message.textContent!, /unsupported/);
  assert.equal(sends().length, count);
  s.dom.window.close();
});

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
