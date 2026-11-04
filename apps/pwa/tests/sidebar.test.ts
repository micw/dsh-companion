import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

async function fixture(width: number) {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const built = await build({ entryPoints: [new URL('../src/sidebar.ts', import.meta.url).pathname], bundle: true, write: false, format: 'iife', globalName: 'navigation' });
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  Object.defineProperty(dom.window, 'innerWidth', { value: width, writable: true });
  dom.window.eval(built.outputFiles[0].text + '\nwindow.navigationTest = navigation;');
  const doc = dom.window.document;
  const runtime = doc.getElementById('runtime') as HTMLSelectElement;
  const session = doc.getElementById('session') as HTMLSelectElement;
  runtime.add(new dom.window.Option('Workstation', 'runtime-stable'));
  runtime.value = 'runtime-stable';
  session.add(new dom.window.Option('Alpha project', 'session-alpha'));
  session.add(new dom.window.Option('Beta project', 'session-beta'));
  session.value = 'session-alpha';
  const sync = (dom.window as any).navigationTest.setupSidebar();
  return { dom, doc, runtime, session, sync };
}

test('session filtering is text-only: stable selection and drafts remain untouched', async () => {
  const { dom, doc, runtime, session, sync } = await fixture(1200);
  let changes = 0;
  runtime.addEventListener('change', () => changes++);
  session.addEventListener('change', () => changes++);
  const composer = doc.getElementById('composer') as HTMLTextAreaElement;
  composer.value = 'Unsent draft';
  const filter = doc.getElementById('session-filter') as HTMLInputElement;
  filter.value = ' BETA '; filter.dispatchEvent(new dom.window.Event('input'));
  assert.equal(doc.querySelectorAll('#session-list button').length, 1);
  assert.equal((doc.querySelector('#session-list button') as HTMLElement).dataset.sessionId, 'session-beta');
  assert.equal(session.value, 'session-alpha'); assert.equal(runtime.value, 'runtime-stable');
  assert.equal(changes, 0); assert.equal(composer.value, 'Unsent draft');
  filter.value = 'missing'; filter.dispatchEvent(new dom.window.Event('input'));
  assert.match(doc.getElementById('session-list')!.textContent!, /No matching/);
  filter.value = ''; sync();
  assert.equal(doc.querySelector('[data-session-id="session-alpha"]')!.getAttribute('aria-pressed'), 'true');
  (doc.querySelector('[data-session-id="session-beta"]') as HTMLButtonElement).click();
  assert.equal(session.value, 'session-beta'); assert.equal(changes, 1);
  dom.window.close();
});

test('mobile navigation opens, traps focus, closes by Escape/backdrop/session and returns focus', async () => {
  const { dom, doc } = await fixture(390);
  const toggle = doc.getElementById('menu-toggle') as HTMLButtonElement;
  const close = doc.getElementById('sidebar-close') as HTMLButtonElement;
  const sidebar = doc.getElementById('sidebar')!;
  const workspace = doc.getElementById('workspace')!;
  const open = () => { toggle.focus(); toggle.click(); assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assert.equal(sidebar.getAttribute('aria-modal'), 'true'); assert.equal(doc.activeElement, close); assert.equal(workspace.inert, true); };
  const closed = () => { assert.equal(toggle.getAttribute('aria-expanded'), 'false'); assert.equal(doc.activeElement, toggle); assert.equal(workspace.inert, false); assert.equal(sidebar.inert, true); };
  open();
  close.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  const last = doc.querySelector('[data-session-id="session-beta"]')!;
  assert.equal(doc.activeElement, last);
  last.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(doc.activeElement, close);
  doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); closed();
  open(); (doc.getElementById('sidebar-backdrop') as HTMLButtonElement).click(); closed();
  open(); (last as HTMLButtonElement).click(); closed();
  open(); close.click(); closed();
  Object.defineProperty(dom.window, 'innerWidth', { value: 1200 }); dom.window.dispatchEvent(new dom.window.Event('resize'));
  assert.equal(sidebar.inert, false);
  assert.equal(workspace.inert, false);
  dom.window.close();
});
