import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { ChatView, renderMarkdown } from '../src/view';
import { Transport, draftKey, runtimes, sessions, websocketURL } from '../src/protocol';
const dom = new JSDOM('<main id="chat"></main>', { url: 'https://gateway.example.com/dsh/' });
Object.assign(globalThis, { document: dom.window.document });
test('relative websocket and stable collision-free draft identity', () => {
  assert.equal(websocketURL('https://gateway.example.com/dsh/'), 'wss://gateway.example.com/dsh/client');
  assert.notEqual(draftKey('a/b','c'), draftKey('a','b/c'));
  dom.window.sessionStorage.setItem(draftKey('runtime','session'), 'unsent');
  assert.equal(dom.window.sessionStorage.getItem(draftKey('runtime','session')), 'unsent');
});
test('safe markdown rejects raw HTML, unsafe links and image tracking', () => {
  const el = document.createElement('div');
  renderMarkdown(el, '<img src=x onerror=alert(1)>\n[bad](javascript:alert(1))\n![secret](https://tracker.invalid/image)\n**safe**');
  assert.equal(el.querySelector('img'), null); assert.equal(el.querySelector('script'), null);
  assert.equal(el.querySelector('a'), null); assert.equal(el.querySelector('strong')?.textContent, 'safe');
  assert.match(el.textContent!, /onerror/);
});
test('sink reset, streaming, restore and approvals are transient and safe', () => {
  const root = document.createElement('main'), approvals: unknown[] = [];
  const view = new ChatView(root, async (...args) => { approvals.push(args); return true; }, () => {}, () => {});
  const event = (type: string, ...args: unknown[]) => view.event({type,args});
  event('history','user','restored'); event('assistantStart',1,1); event('assistantDelta','Hello '); event('assistantDelta','**world**'); view.flush();
  assert.equal(root.querySelectorAll('article').length, 2); assert.match(root.textContent!, /Hello world/);
  event('process', {type:'approval-pending',turn:1,token:'token',toolName:'<script>',state:'answerable'});
  assert.equal(root.querySelector('script'), null); (root.querySelector('.approval-panel button') as HTMLButtonElement).click();
  assert.deepEqual(approvals, [['token','allowed-once']]); assert.equal(root.querySelector<HTMLButtonElement>('.approval-panel button')?.disabled, true);
  event('reset'); assert.equal(root.children.length,0); event('history','assistant','restored again'); assert.match(root.textContent!, /restored again/);
});
test('stream preserves reading position and history prepend anchor', () => {
  const root = document.createElement('main'); let height = 1000;
  Object.defineProperties(root, {scrollHeight:{get:()=>height},clientHeight:{value:200}}); root.scrollTop = 100;
  const view = new ChatView(root,async()=>true,()=>{},()=>{});
  view.event({type:'assistantStart',args:[1,1]}); height = 1100;
  view.event({type:'assistantDelta',args:['more']}); assert.equal(root.scrollTop,100);
  view.event({type:'historyPrependStart',args:[]}); view.event({type:'history',args:['user','older']}); view.event({type:'historyPrependEnd',args:[]}); assert.equal(root.scrollTop,100);
});
class Socket extends EventTarget {
  readyState = 1; sent: string[] = [];
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)})); }
}
test('disconnect rejects indeterminate mutations, no replay; unknown response reported', async () => {
  const socket = new Socket(), messages: string[] = [];
  const t = new Transport(socket as unknown as WebSocket,()=>{},s=>messages.push(s));
  const result = t.request('runtime','session.send',{channelId:'channel',text:'draft'});
  socket.close(); await assert.rejects(result,/indeterminate/); assert.equal(socket.sent.length,1);
  socket.message({type:'response',id:'unknown',ok:true}); assert.match(messages.at(-1)!,/indeterminate/);
});
test('validates lists and correlates response', async () => {
  assert.throws(()=>runtimes([{runtimeId:1,name:'bad'}])); assert.throws(()=>sessions([{sessionId:'s'}]));
  assert.deepEqual(sessions({sessions:[]}),[]);
  assert.deepEqual(sessions({sessions:[{sessionId:'actual',title:'Actual title',running:true}]}),[{sessionId:'actual',displayTitle:'Actual title',cwd:'Unknown directory',running:true}]);
  assert.deepEqual(sessions([{sessionId:'optional',title:'Optional'}]),[{sessionId:'optional',displayTitle:'Optional',cwd:'Unknown directory',running:false}]);
  assert.throws(()=>sessions([{sessionId:'s',title:'Bad',cwd:42}]));
  const socket = new Socket(), t = new Transport(socket as unknown as WebSocket,()=>{},()=>{});
  const response = t.request('r','sessions.list',{}); const frame = JSON.parse(socket.sent[0]);
  assert.equal(frame.type,'request'); socket.message({type:'response',id:frame.id,ok:true,result:{sessions:[]}});
  assert.deepEqual(await response,{sessions:[]}); t.close();
});
test('service worker intercepts only exact static shell URLs, never APIs or commands', async () => {
  const callbacks = new Map<string,(e: any)=>void>();
  vm.runInNewContext(await readFile(new URL('../src/sw.js',import.meta.url),'utf8'), {self:{registration:{scope:'https://gateway.example.com/dsh/'},addEventListener:(name: string,cb: any)=>callbacks.set(name,cb)},URL,Response,fetch:()=>Promise.resolve(new Response('shell')),caches:{}});
  const handler = callbacks.get('fetch')!;
  for (const [url,method,expected] of [['https://gateway.example.com/dsh/','GET',true],['https://gateway.example.com/dsh/app.js','GET',true],['https://gateway.example.com/dsh/api/me','GET',false],['https://gateway.example.com/dsh/api/login','POST',false],['https://gateway.example.com/dsh/client','GET',false],['https://gateway.example.com/dsh/app.js?private=1','GET',false],['https://other.invalid/dsh/app.js','GET',false]] as const) {
    let intercepted = false; handler({request:{url,method},respondWith:()=>{intercepted=true;}}); assert.equal(intercepted,expected,url);
  }
});


test('PWA adapter resets canonical queue and insights before accepting a different session snapshot', () => {
  const fixture = new JSDOM('<div id="session-extras"></div><main id="chat"></main><div id="queue-preview"></div>', { url: 'https://gateway.example.com/dsh/' });
  const doc = fixture.window.document;
  const view = new ChatView(doc.getElementById('chat')!, async () => true, () => {}, () => {});
  try {
    view.event({ type: 'modelSelection', args: [{ provider: 'fixture', model: 'old' }] });
    view.event({ type: 'queue', args: [[{ id: 'old-item', sourceKind: 'user', placement: 'queued', text: '<script>literal old prompt</script>', images: [] }]] });
    assert.match(doc.getElementById('session-extras')!.textContent!, /fixture\/old/);
    assert.match(doc.getElementById('queue-preview')!.textContent!, /literal old prompt/);
    assert.equal(doc.querySelector('script'), null);
    view.event({ type: 'reset', args: [] });
    assert.equal(doc.querySelector('[data-item-id="old-item"]'), null);
    assert.doesNotMatch(doc.getElementById('session-extras')!.textContent!, /fixture\/old/);
    view.event({ type: 'modelSelection', args: [{ provider: 'fixture', model: 'fresh' }] });
    view.event({ type: 'queue', args: [[{ id: 'new-item', sourceKind: 'user', placement: 'queued', text: 'Fresh prompt', images: [] }]] });
    assert.match(doc.getElementById('session-extras')!.textContent!, /fixture\/fresh/);
    assert.equal(doc.querySelectorAll('[data-item-id]').length, 1);
    assert.match(doc.getElementById('queue-preview')!.textContent!, /Fresh prompt/);
  } finally { view.dispose(); fixture.window.close(); }
});
