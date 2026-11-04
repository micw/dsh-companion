import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
const flush = async () => { for (let i=0;i<10;i++) await new Promise<void>(r=>setImmediate(r)); };
test('late fetch, login and old websocket handlers cannot take ownership after Reconnect',async()=>{
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const built=await build({entryPoints:[new URL('../src/main.ts',import.meta.url).pathname],bundle:true,write:false,format:'iife',loader:{'.css':'empty'}});
  const dom=new JSDOM(html,{url:'https://gateway.example.com/dsh/',runScripts:'outside-only'}),w=dom.window;
  const pending: {url:string;resolve:(r:any)=>void}[]=[], sockets:any[]=[];
  class Socket extends w.EventTarget {
    static OPEN=1; readyState=0;
    constructor() { super(); sockets.push(this); }
    send() {} close() {this.readyState=3;this.dispatchEvent(new w.Event('close'));}
    open() {this.readyState=1;this.dispatchEvent(new w.Event('open'));}
  }
  Object.assign(w,{WebSocket:Socket,fetch:(url:string)=>new Promise(resolve=>pending.push({url,resolve}))});
  const resolve=(item:{resolve:(r:any)=>void},data:any,ok=true)=>item.resolve({ok,json:async()=>data});
  w.eval(built.outputFiles[0].text); await flush(); const original=pending.shift()!;
  (w.document.getElementById('reconnect') as HTMLButtonElement).click(); await flush();
  resolve(pending.shift()!,{csrfToken:'new'}); await flush(); resolve(pending.shift()!,{runtimes:[{runtimeId:'new',name:'New'}]}); await flush(); sockets[0].open();
  resolve(original,{},false); await flush(); assert.equal((w.document.getElementById('login') as HTMLElement).hidden,true);
  assert.equal((w.document.getElementById('runtime') as HTMLSelectElement).options[1].value,'new');
  (w.document.getElementById('reconnect') as HTMLButtonElement).click(); await flush(); resolve(pending.shift()!,{csrfToken:'latest'}); await flush(); resolve(pending.shift()!,{runtimes:[{runtimeId:'latest',name:'Latest'}]}); await flush(); sockets[1].open();
  sockets[0].close(); sockets[0].dispatchEvent(new w.Event('error')); sockets[0].open(); sockets[0].dispatchEvent(new w.MessageEvent('message',{data:JSON.stringify({type:'runtimes',runtimes:[]})}));
  assert.equal((w.document.getElementById('runtime') as HTMLSelectElement).disabled,false); assert.equal((w.document.getElementById('runtime') as HTMLSelectElement).options[1].value,'latest');
  const token=w.document.getElementById('token') as HTMLInputElement; token.value='token'; w.document.getElementById('login')!.dispatchEvent(new w.Event('submit',{cancelable:true})); await flush(); const oldLogin=pending.shift()!;
  (w.document.getElementById('reconnect') as HTMLButtonElement).click(); await flush(); resolve(pending.shift()!,{csrfToken:'final'}); await flush(); resolve(pending.shift()!,{runtimes:[]}); await flush(); sockets[2].open();
  resolve(oldLogin,{}); await flush(); assert.equal(pending.length,0,'late login does not restart connection'); assert.equal(sockets.length,3);
  dom.window.close();
});
