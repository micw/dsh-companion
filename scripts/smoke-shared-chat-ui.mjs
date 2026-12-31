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
const allowed = new Set(['main.js','style.css','transcript-state.js','scroll-diagnostics.js','mermaid-bundle.js','math.js','chat-ui.js','chat-ui.css']);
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
 await page.addInitScript(()=>{
    window.__diagramBlobs = new Map();
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob.type === 'image/svg+xml') window.__diagramBlobs.set(url, blob);
      return url;
    };
  });
  await page.goto(base+'/vscode/');
 await page.waitForFunction(()=>window.__hostPosts.some(m=>m.type==='ready'));
 assert.equal(mermaidFetches,0,'diagram engine must remain lazy');
 const send=async message=>page.evaluate(message=>window.dispatchEvent(new MessageEvent('message',{data:message})),message);
 await send({type:'backendConnection',phase:'connected',ready:true});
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
 const tex = String.raw`\frac{f_\mathrm{neu}}{f_\mathrm{alt}} =
\sqrt{\frac{100}{220}} \approx 0{,}674`;
 const formula = `Selected **stream** text grows\n\n\\[\n${tex}\n`;
 const requests = () => page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.endsWith('/math.js')).length);
 await send({type:'assistantRender',text:formula});
 await page.waitForFunction(() => document.querySelector('.message.assistant .body').textContent.includes('674'));
 assert.equal(await requests(),0,'unfinished math must not load KaTeX');
 await send({type:'assistantRender',text:formula+'\\]'});
 const math = page.locator('.math-block .katex');
 await math.waitFor();
 assert.equal(await requests(),1);
 assert.ok(await page.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).length > 0));
 const original = await math.elementHandle();
 await send({type:'assistantRender',text:formula+'\\]\n\nNext $x^2$'});
 await page.locator('.math-inline .katex').waitFor();
 assert.ok(await original.evaluate(node => node === document.querySelector('.math-block .katex')));
 const layout = await math.evaluate(node => ({
   offset: node.querySelector('.katex-html').firstElementChild.getBoundingClientRect().left - node.closest('.body').getBoundingClientRect().left,
   scale: parseFloat(getComputedStyle(node).fontSize) / parseFloat(getComputedStyle(document.querySelector('.math-inline .katex')).fontSize),
 }));
 assert.ok(Math.abs(layout.offset) < 1 && Math.abs(layout.scale - 1.2) < 0.01, 'display math aligns with prose and is 20% larger than inline math');
 await math.hover();
 await page.getByRole('button',{name:'Copy LaTeX'}).click();
 await page.waitForFunction(tex => window.__hostPosts.some(m=>m.type==='copyText' && m.text===tex), tex);
 assert.equal(await requests(),1);
 const graph = Array.from({length: 24}, (_, i) => `N${i}["Component ${i}: Long descriptive label"] --> N${i+1}`).join('\n');
  for (const language of ['text', 'mermaid']) {
    const source = 'Test paragraph.\n\n'.repeat(30) + '```' + language + '\nflowchart TB\n' + graph + '\n```\n\n';
    await send({type:'assistantRender',text:source});
    const diagram = page.locator('.mermaid-rendered .mermaid-diagram');
    if (language === 'mermaid') {
      await diagram.waitFor();
      const labels = await diagram.evaluate(async img => {
        const svg = new DOMParser().parseFromString(await window.__diagramBlobs.get(img.src).text(), 'image/svg+xml');
        // Measure the synthetic fixture's labels at the exported SVG viewport.
        const probe = document.importNode(svg.documentElement, true);
        Object.assign(probe.style, { position:'fixed', left:'-10000px', top:'0', visibility:'hidden' });
        document.body.append(probe);
        try {
          const bounds = probe.getBoundingClientRect();
          const nodes = [...probe.querySelectorAll('.node text')];
          return {
            htmlLabels: probe.querySelectorAll('foreignObject').length,
            text: nodes.map(node => [...node.querySelectorAll('tspan.text-inner-tspan')].map(span => span.textContent.trim()).join(' ')),
            clipped: nodes.filter(node => {
              const rect = node.getBoundingClientRect();
              return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1;
            }).length,
          };
        } finally { probe.remove(); }
      });
      assert.equal(labels.htmlLabels, 0, 'external SVG images use native labels');
      assert.equal(labels.clipped, 0, 'label bounds fit within the SVG viewport');
      for (let i=0;i<24;i++) {
        assert.ok(labels.text.includes(`Component ${i}: Long descriptive label`), `complete SVG label for component ${i}`);
      }
    } else await page.locator('pre').first().waitFor();
    await page.waitForFunction(() => {const e=document.querySelector('#output');return e.scrollHeight-e.scrollTop-e.clientHeight<2;});
    const image = language === 'mermaid' ? await diagram.elementHandle() : null;
    await page.evaluate(() => {
      const e=document.querySelector('#output');let previous=e.scrollTop;
      window.__largestBacktrack=0;
      const sample=()=>{const next=e.scrollTop;window.__largestBacktrack=Math.max(window.__largestBacktrack,previous-next);previous=next;window.__scrollSample=requestAnimationFrame(sample);};
      window.__scrollSample=requestAnimationFrame(sample);
    });
    let appended='';
    for (let i=0;i<8;i++) {
      const text=`Streaming paragraph ${i}.`;
      appended+=text+'\n\n';
      await send({type:'assistantRender',text:source+appended});
      await page.getByText(text,{exact:true}).waitFor();
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      if(image) assert.ok(await image.evaluate(node=>node === document.querySelector('.mermaid-rendered .mermaid-diagram')), 'unchanged diagram keeps its original image');
    }
    const backtrack=await page.evaluate(()=>{cancelAnimationFrame(window.__scrollSample);return window.__largestBacktrack;});
    assert.ok(backtrack<=2, `${language} stream scrolled backwards by ${backtrack}px`);
  }
  assert.equal(mermaidFetches,1);
  let imageRequests = 0;
  await page.route('https://images.example.test/**', async route => {
    imageRequests++;
    assert.equal(route.request().headers().referer, undefined);
    if (route.request().url().endsWith('/missing.png')) return route.fulfill({status:404});
    return route.fulfill({contentType:'image/png', body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64')});
  });
  const remoteImage = '![Heating diagram](https://images.example.test/diagram.png)';
  await send({type:'assistantRender',text:remoteImage});
  const loadImage = page.getByRole('button',{name:'Load external image from images.example.test: Heating diagram'});
  await loadImage.waitFor();
  const preview = page.locator('.external-image-preview');
  assert.equal(await preview.count(),0);
  assert.equal(imageRequests,0);
  await loadImage.press('Enter');
  await preview.waitFor();
  const loadedImage = await preview.elementHandle();
  await send({type:'assistantRender',text:remoteImage+'\n\nMore about heating.'});
  await page.getByText('More about heating.',{exact:true}).waitFor();
  assert.ok(await loadedImage.evaluate(node=>node === document.querySelector('.external-image-preview')));
  assert.equal(imageRequests,1);
  await send({type:'assistantRender',text:remoteImage.replace('diagram.png','missing.png')});
  await loadImage.waitFor();
  assert.equal(await preview.count(),0);
  assert.equal(imageRequests,1);
  await loadImage.click();
  await page.getByText('Image could not be loaded.',{exact:true}).waitFor();
  assert.ok(await loadImage.isEnabled());
  await send({type:'message',role:'assistant',turn:1,step:1,time:3,text:remoteImage.replace('Heating diagram','Restored diagram')});
  await page.getByRole('button',{name:'Load external image from images.example.test: Restored diagram'}).waitFor();
  assert.equal(imageRequests,2,'restored Markdown must not load a remote image');
  await send({type:'process',event:{type:'tool-call',turn:1,callId:'call',name:'write',summary:'Write fixture',detail:JSON.stringify({file_path:'src/a.ts',content:'hidden body'})}});
 await send({type:'process',event:{type:'approval-asked',turn:1,id:'durable',callId:'call',toolName:'write'}});
 await send({type:'process',event:{type:'approval-pending',turn:1,token:'00000000-0000-4000-8000-000000000001',callId:'call',toolName:'write',state:'answerable'}});
 const approval=page.locator('.approval-panel');await approval.getByRole('button',{name:'Allow once',exact:true}).waitFor();
 await approval.getByRole('button',{name:'Allow once',exact:true}).click();
 assert.equal(await page.evaluate(()=>window.__hostPosts.filter(m=>m.type==='answerApproval').length),1);
 await send({type:'process',event:{type:'approval-decided',turn:1,id:'durable',outcome:'allowed-once'}});
 assert.equal(await approval.locator('button').count(),0);
 assert.equal(await approval.isVisible(),false,'closed approval actions must not leave an empty bordered box');
 await send({type:'permissionSelection',selection:{currentValue:'workspace-write',options:[{value:'workspace-write',name:'Workspace Write'},{value:'danger-full-access',name:'Full Access'}]}});
 await send({type:'process',event:{type:'approval-asked',turn:1,id:'full-access-durable',callId:'full-access-call',toolName:'bash'}});
 await send({type:'process',event:{type:'approval-pending',turn:1,token:'00000000-0000-4000-8000-000000000002',callId:'full-access-call',toolName:'bash',state:'answerable'}});
 const fullButton=page.getByRole('button',{name:'Full Access for this Session…',exact:true});
 await fullButton.click();
 const firstFull=await page.evaluate(()=>window.__hostPosts.filter(m=>m.type==='approveWithFullAccess').at(-1));
 assert.ok(firstFull?.requestId); assert.equal(firstFull.token,'00000000-0000-4000-8000-000000000002');
 await send({type:'fullAccessApprovalResult',requestId:firstFull.requestId,token:firstFull.token,status:'cancelled'});
 await page.waitForFunction(()=>[...document.querySelectorAll('.approval-panel button')].some(b=>b.textContent==='Full Access for this Session…'&&!b.disabled));
 await fullButton.click();
 const secondFull=await page.evaluate(()=>window.__hostPosts.filter(m=>m.type==='approveWithFullAccess').at(-1));
 assert.notEqual(secondFull.requestId,firstFull.requestId);
 await send({type:'fullAccessApprovalResult',requestId:secondFull.requestId,token:secondFull.token,status:'accepted'});
 assert.equal(await fullButton.isDisabled(),true);
 await send({type:'process',event:{type:'approval-decided',turn:1,id:'full-access-durable',outcome:'allowed-once'}});
 assert.equal(await fullButton.count(),0);
 assert.equal(await page.locator('.approval-panel:visible').count(),0);
 await send({type:'assistantTime',time:10});
 await send({type:'process',event:{type:'turn-summary',turn:1,summary:{completedAt:10,runMs:1000,reason:'completed',usage:{uncachedInputTokens:10,cacheReadTokens:10,outputTokens:3,totalTokens:23,routes:['fixture/model']},cost:{totals:[{currency:'USD',nanos:1000000}],coverage:{accountedTurns:1,unaccountedTurns:1},breakdown:[{kind:'estimated',currency:'USD',nanos:1000000,calls:1}]}}}});
 await page.waitForFunction(()=>document.querySelector('.stat-trigger'));
 await page.locator('.turn-summary-footer [data-stat="usage"] .stat-trigger').click();
 await page.locator('.turn-summary-footer [data-stat="cost"] .stat-trigger').click();
 assert.equal(await page.locator('.stat-panel:not([hidden])').count(),2);
 await send({type:'process',event:{type:'turn-end',turn:1,time:10,reason:'completed',seq:20,replay:false}});
 assert.equal(await page.locator('.turn-fork').count(),1);
 const initialCatalog={default:{provider:'old',model:'old-model'},routableProviders:['old'],failures:[],groups:[{id:'old',name:'Old',models:[{id:'old-model',name:'Old model'}]}]};
 await send({type:'connected'});
 await send({type:'running',value:false});
 await send({type:'modelCatalog',catalog:initialCatalog});
 await send({type:'modelSelection',selection:{provider:'old',model:'old-model'}});
 await page.locator('#model-trigger').click();
 assert.equal(await page.evaluate(()=>window.__hostPosts.filter(m=>m.type==='refreshModelCatalog').length),1);
 await page.locator('#model-search').fill('iq');
 assert.equal(await page.getByText('No models match this search.',{exact:true}).count(),1);
 await send({type:'modelCatalog',catalog:{...initialCatalog,routableProviders:['old','local'],groups:[...initialCatalog.groups,{id:'local',name:'Strata Lokal',models:[{id:'iq3_s',name:'iq3_s',context:{contextWindow:131072}}]}]}});
 assert.equal(await page.locator('#model-search').inputValue(),'iq');
 assert.equal(await page.getByText('iq3_s',{exact:true}).count(),1);
 assert.equal(await page.getByText('No models match this search.',{exact:true}).count(),0);
 assert.deepEqual(errors,[]);
 await context.close();
 console.log('Actual VS Code shell browser smoke passed: safe raw Markdown, lazy Mermaid, selection, approvals and independent summary panels.');
}finally{await browser?.close();await new Promise(done=>server.close(done));}
