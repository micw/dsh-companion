import assert from 'node:assert/strict';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {captureSelection, restoreSelection, reconcileTranscriptNodes, StreamingRenderer, ScrollController} from '../src/streaming.js';
const setup = () => new JSDOM('<div id="root"><p>Hello world</p></div>',{pretendToBeVisual:true});
test('unchanged nodes survive appending streamed text and selection relocates across structure',() => {
  const dom=setup(), doc=dom.window.document, root=doc.getElementById('root')!;
  const p=root.firstChild!, text=p.firstChild!;
  doc.getSelection()!.setBaseAndExtent(text,6,text,11);
  const saved=captureSelection(root)!;
  const template=doc.createElement('template'); template.innerHTML='<p>Hello world!</p>';
  reconcileTranscriptNodes(root,template.content); assert.equal(root.firstChild,p); assert.equal(p.firstChild,text);
  template.innerHTML='<pre>Prefix Hello <strong>world</strong>!</pre>'; reconcileTranscriptNodes(root,template.content);
  restoreSelection(root,saved); assert.equal(doc.getSelection()!.toString(),'world');
});
test('updates coalesce and pointer drags defer rendering until flush; reset flushes',() => {
  const dom=setup(), doc=dom.window.document, root=doc.getElementById('root')!; let renders=0;
  const renderer=new StreamingRenderer({document:doc,render:s=>{renders++;return `<p>${s}</p>`;}});
  renderer.update(root,'one'); renderer.update(root,'two'); assert.equal(renders,0); renderer.flush(); assert.equal(renders,1); assert.equal(root.textContent,'two');
  doc.dispatchEvent(new dom.window.Event('pointerdown')); renderer.update(root,'three'); renderer.flush(); assert.equal(renders,1);
  doc.dispatchEvent(new dom.window.Event('pointerup')); renderer.reset(); assert.equal(root.textContent,'three'); renderer.dispose(); renderer.update(root,'four'); renderer.flush(); assert.equal(root.textContent,'three'); dom.window.close();
});
test('nonvisual documents use timer fallback and host interaction defers flush',async () => {
  const dom = new JSDOM('<div id="root"></div>'), doc = dom.window.document, root = doc.getElementById('root')!;
  let interacting = true;
  const renderer = new StreamingRenderer({document:doc,render:source=>`<p>${source}</p>`,isInteracting:()=>interacting});
  renderer.update(root,'first'); renderer.flush(); assert.equal(root.textContent,'');
  interacting = false; renderer.update(root,'second');
  await new Promise(resolve=>setTimeout(resolve,30)); assert.equal(root.textContent,'second');
  renderer.update(root,'third'); renderer.dispose(); assert.equal(root.textContent,'third'); dom.window.close();
});
test('layout scroll events do not change user intent and prepend retains position',() => {
  const dom=setup(), root=dom.window.document.getElementById('root')!;
  Object.defineProperties(root,{scrollHeight:{value:1000,configurable:true},clientHeight:{value:100}});
  const scroll=new ScrollController(root); scroll.onLayoutChanged(); assert.equal(root.scrollTop,900);
  root.dispatchEvent(new dom.window.WheelEvent('wheel',{deltaY:-10})); assert.equal(scroll.mode,'sticky'); root.scrollTop=400;
  root.dispatchEvent(new dom.window.Event('scroll')); scroll.onLayoutChanged(); assert.equal(root.scrollTop,400);
  const child=root.firstElementChild!; let top=10;
  child.getBoundingClientRect=()=>({top,bottom:top+20} as DOMRect);
  scroll.beginPrepend(); top=110; scroll.endPrepend(); assert.equal(root.scrollTop,500);
  scroll.reset(); assert.equal(scroll.mode,'follow'); scroll.dispose(); dom.window.close();
});
