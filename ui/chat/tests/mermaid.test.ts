import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {MermaidController, type MermaidApi} from '../src/mermaid.js';
import {StreamingRenderer} from '../src/streaming.js';
function setup() {
  const dom=new JSDOM('<div id="root"><div class="mermaid-block" data-mermaid-closed="true"><pre><code>graph TD; A-->B</code></pre></div></div>');
  let created=0; const revoked:string[]=[];
  const create=URL.createObjectURL, revoke=URL.revokeObjectURL;
  URL.createObjectURL=()=>`blob:test-${++created}`; URL.revokeObjectURL=url=>{revoked.push(url);};
  return {dom,root:dom.window.document.getElementById('root')!,block:dom.window.document.querySelector('.mermaid-block')!,revoked,cleanup:()=>{URL.createObjectURL=create;URL.revokeObjectURL=revoke;dom.window.close();}};
}
test('element roots from independent DOM realms do not require global constructors',async()=>{
  const env=setup(); const other=new JSDOM('<div class="mermaid-block" data-mermaid-closed="true"><pre><code>graph TD; X--&gt;Y</code></pre></div>');
  assert.equal(typeof globalThis.Element,'undefined');
  let renders=0;
  const controller=new MermaidController({load:async()=>({initialize:()=>{},render:async()=>{renders++;return {svg:'<svg/>'};}}),theme:()=> 'default'});
  await controller.scan(env.block); await controller.scan(other.window.document.body.firstElementChild!);
  assert.equal(renders,2); assert.ok(env.block.querySelector('img')); assert.ok(other.window.document.querySelector('img'));
  controller.dispose(); other.window.close(); env.cleanup();
});
test('lazy closed fence only, strict image rendering, theme revisions and orphan revoke',async()=>{
  const env=setup(); let loads=0,renders=0; let theme:'dark'|'default'='default';
  const api:MermaidApi={initialize:options=>assert.equal(options.securityLevel,'strict'),render:async()=>{renders++;return {svg:'<svg xmlns="http://www.w3.org/2000/svg"/>'};}};
  const controller=new MermaidController({load:async()=>{loads++;return api;},theme:()=>theme});
  env.block.removeAttribute('data-mermaid-closed'); await controller.scan(env.root); assert.equal(loads,0);
  env.block.setAttribute('data-mermaid-closed','true'); await controller.scan(env.root); assert.equal(renders,1); assert.ok(env.block.querySelector('img')); assert.equal(env.block.querySelector('svg'),null);
  await controller.scan(env.root); assert.equal(renders,1); theme='dark'; await controller.scan(env.root); assert.equal(renders,2); assert.equal(env.revoked.length,1);
  env.block.remove(); await controller.scan(env.root); assert.equal(env.revoked.length,2); controller.dispose(); env.cleanup();
});
test('failed graphs stay code without scan retry loops',async()=>{
  const env=setup(); let renders=0;
  const controller=new MermaidController({load:async()=>({initialize:()=>{},render:async()=>{renders++;throw Error('bad graph');}}),theme:()=> 'default'});
  await controller.scan(env.root); await controller.scan(env.root); assert.equal(renders,1); assert.equal(env.block.querySelector('img'),null); assert.ok(env.block.querySelector('pre code'));
  controller.reset(); await controller.scan(env.root); assert.equal(renders,2); controller.dispose(); env.cleanup();
});
test('streaming reconciliation retains unchanged diagrams and replaces changed sources',async()=>{
  const env=setup(); let renders=0, loads=0;
  const controller=new MermaidController({load:async()=>{loads++;return {initialize:()=>{},render:async()=>{renders++;return {svg:'<svg/>'};}};},theme:()=> 'default'});
  const renderer=new StreamingRenderer({document:env.dom.window.document,render:source=>`<div class="mermaid-block" data-mermaid-closed="true"><pre><code>graph TD; ${source}--&gt;B</code></pre></div><p>More streamed text</p>`});
  await controller.scan(env.root); const oldImage=env.block.querySelector('img')!;
  renderer.update(env.root,'A'); renderer.flush(); await controller.scan(env.root);
  assert.equal(env.root.firstElementChild,env.block); assert.equal(env.block.querySelector('img'),oldImage);
  assert.equal(env.revoked.length,0);
  renderer.update(env.root,'C'); renderer.flush(); await controller.scan(env.root);
  const newImage=env.block.querySelector('img')!;
  assert.ok(newImage); assert.notEqual(newImage.src,oldImage.src); assert.equal(renders,2); assert.equal(loads,1); assert.equal(env.revoked.length,1);
  controller.reset(); assert.equal(env.revoked.length,2); assert.equal(env.block.querySelector('img'),null);
  renderer.dispose(); controller.dispose(); env.cleanup();
});
test('stale pending renders cannot attach after source change, reset, or disposal',async()=>{
  for (const action of ['source','reset','dispose']) {
    const env=setup(); let finish!:(value:{svg:string})=>void;
    const controller=new MermaidController({load:async()=>({initialize:()=>{},render:()=>new Promise(resolve=>{finish=resolve;})}),theme:()=> 'default'});
    const pending=controller.scan(env.root); await Promise.resolve(); await Promise.resolve();
    if(action==='source') env.block.querySelector('code')!.textContent='graph TD; X-->Y'; else if(action==='reset')controller.reset(); else controller.dispose();
    finish({svg:'<svg/>'}); await pending; assert.equal(env.block.querySelector('img'),null); controller.dispose(); env.cleanup();
  }
});


test('external SVG images receive finite intrinsic dimensions from a responsive Mermaid viewBox', async () => {
  const env = setup(); let blob: Blob | undefined;
  URL.createObjectURL = value => { blob = value as Blob; return 'blob:dimensions'; };
  const controller = new MermaidController({ load: async () => ({ initialize: () => {}, render: async () => ({ svg: '<svg width="100%" viewBox="0 0 86.5 174" xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>' }) }), theme: () => 'default' });
  try {
    await controller.scan(env.root);
    const text = await blob!.text();
    assert.match(text, /width="86.5" height="174"/);
    assert.doesNotMatch(text, /width="100%"/);
    assert.equal(env.root.querySelector('svg'), null);
  } finally { controller.dispose(); env.cleanup(); }
});
