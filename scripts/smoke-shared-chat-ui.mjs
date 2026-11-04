#!/usr/bin/env node
/** Real browser parity smoke: isolated PWA-style and actual VS Code shell adapters, no running DSH or VS Code. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';
const { values } = parseArgs({ options: { playwright: { type:'string' }, browser: { type:'string' } }, strict:true });
if (!values.playwright || !values.browser) throw new Error('Provide explicit --playwright and --browser paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const source = await readFile('vscode/src/extension.ts','utf8');
const renderSource = source.slice(source.indexOf('function editorHtml('));
const sandbox = { randomBytes };
vm.runInNewContext(ts.transpileModule(renderSource+'\nglobalThis.render = editorHtml;', { compilerOptions:{ target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS } }).outputText,sandbox);
const html = sandbox.render({ cspSource:"'self'",asWebviewUri: uri=>({toString:()=>`/vscode/${uri}`}) },'transcript-state.js','scroll-diagnostics.js','mermaid-bundle.js','main.js','style.css','chat-ui.js','chat-ui.css');
const allowed = new Set(['main.js','style.css','transcript-state.js','scroll-diagnostics.js','mermaid-bundle.js','chat-ui.js','chat-ui.css']);
const server=createServer((req,res)=>{void(async()=>{
 const url=new URL(req.url,'http://localhost');
 if(url.pathname==='/vscode/'){res.setHeader('Content-Type','text/html');res.end(html);return;}
 const file=url.pathname.replace('/vscode/','');if(!allowed.has(file)){res.writeHead(404).end();return;}
 res.setHeader('Content-Type',file.endsWith('.css')?'text/css':'text/javascript');res.end(await readFile(`vscode/media/${file}`));
})().catch(()=>res.writeHead(500).end());});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try{
 browser=await chromium.launch({executablePath:resolve(values.browser),headless:true,args:['--no-sandbox']});
 const context=await browser.newContext({viewport:{width:900,height:900}});const page=await context.newPage();const errors=[];let mermaidFetches=0;
 page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.url().includes('mermaid-bundle.js'))mermaidFetches++;});
 await page.addInitScript(()=>{window.__hostPosts=[];window.acquireVsCodeApi=()=>({getState:()=>({}),setState:()=>{},postMessage:m=>window.__hostPosts.push(m)});});
 await page.goto(base+'/vscode/');
 await page.waitForFunction(()=>window.__hostPosts.some(m=>m.type==='ready'));
 assert.equal(mermaidFetches,0,'diagram engine must remain lazy');
 const send=async message=>page.evaluate(message=>window.dispatchEvent(new MessageEvent('message',{data:message})),message);
 await send({type:'process',event:{type:'turn-start',turn:1,time:1}});
 await send({type:'message',role:'user',text:'<b>literal prompt</b>',time:2,turn:1,step:1});
 assert.equal(await page.locator('.message.user b').count(),0);
 await send({type:'assistantStart',turn:1,step:1});
 await send({type:'assistantRender',text:'Selected **stream** text',html:'<img src=x onerror=alert(1)>'});
 await page.locator('.message.assistant .body strong').waitFor();
 await page.evaluate(()=>{const node=document.querySelector('.message.assistant .body strong').firstChild;const range=document.createRange();range.selectNodeContents(node);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);});
 await send({type:'assistantRender',text:'Selected **stream** text grows\n\n```ts\nconst safe = 1;\n```',html:'<script>bad</script>'});
 await page.waitForFunction(()=>document.querySelector('.message.assistant .body').textContent.includes('grows'));
 assert.equal(await page.evaluate(()=>getSelection().toString()),'stream');
 assert.equal(await page.locator('.message.assistant .body script,.message.assistant .body img').count(),0);
 await page.evaluate(()=>getSelection().removeAllRanges());
 await send({type:'assistantRender',text:'Selected **stream** text grows\n\n```mermaid\ngraph TD\nA-->B\n```'});
 await page.locator('.mermaid-diagram').waitFor();
 await page.waitForFunction(()=>document.querySelector('.mermaid-block')?.classList.contains('mermaid-rendered'));
 assert.equal(mermaidFetches,1);
 await send({type:'assistantRender',text:'Selected **stream** text grows\n\n```mermaid\ngraph TD\nA-->B\n```\n\nAfter diagram'});
 await page.getByText('After diagram',{exact:true}).waitFor();
 await page.waitForFunction(()=>document.querySelector('.mermaid-block')?.classList.contains('mermaid-rendered'));
 assert.equal(await page.locator('.mermaid-diagram').count(),1);
 await send({type:'process',event:{type:'tool-call',turn:1,callId:'call',name:'write',summary:'Write fixture',detail:JSON.stringify({file_path:'src/a.ts',content:'hidden body'})}});
 await send({type:'process',event:{type:'approval-asked',turn:1,id:'durable',callId:'call',toolName:'write'}});
 await send({type:'process',event:{type:'approval-pending',turn:1,token:'00000000-0000-4000-8000-000000000001',callId:'call',toolName:'write',state:'answerable'}});
 const approval=page.locator('.approval-panel');await approval.getByRole('button',{name:'Allow once',exact:true}).waitFor();
 await approval.getByRole('button',{name:'Allow once',exact:true}).click();
 assert.equal(await page.evaluate(()=>window.__hostPosts.filter(m=>m.type==='answerApproval').length),1);
 await send({type:'process',event:{type:'approval-decided',turn:1,id:'durable',outcome:'allowed-once'}});
 assert.equal(await approval.locator('button').count(),0);
 await send({type:'assistantTime',time:10});
 await send({type:'process',event:{type:'turn-summary',turn:1,summary:{completedAt:10,runMs:1000,reason:'completed',usage:{uncachedInputTokens:10,cacheReadTokens:10,outputTokens:3,totalTokens:23,routes:['fixture/model']},cost:{totals:[{currency:'USD',nanos:1000000}],coverage:{accountedTurns:1,unaccountedTurns:1},breakdown:[{kind:'estimated',currency:'USD',nanos:1000000,calls:1}]}}}});
 await page.waitForFunction(()=>document.querySelector('.stat-trigger'));
 await page.locator('.turn-summary-footer [data-stat="usage"] .stat-trigger').click();
 await page.locator('.turn-summary-footer [data-stat="cost"] .stat-trigger').click();
 assert.equal(await page.locator('.stat-panel:not([hidden])').count(),2);
 await send({type:'process',event:{type:'turn-end',turn:1,time:10,reason:'completed',seq:20,replay:false}});
 assert.equal(await page.locator('.turn-fork').count(),1);
 assert.deepEqual(errors,[]);
 await context.close();
 console.log('Actual VS Code shell browser smoke passed: safe raw Markdown, lazy Mermaid, selection, approvals and independent summary panels.');
}finally{await browser?.close();await new Promise(done=>server.close(done));}
