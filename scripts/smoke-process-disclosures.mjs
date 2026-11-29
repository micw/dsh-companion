#!/usr/bin/env node
/** Owned-browser regression for process disclosures in both production host adapters. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';
import esbuild from '../vscode/node_modules/esbuild/lib/main.js';

const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide explicit --playwright and --browser paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const source = await readFile('vscode/src/extension.ts', 'utf8');
const sandbox = { randomBytes };
vm.runInNewContext(ts.transpileModule(source.slice(source.indexOf('function editorHtml(')) + '\nglobalThis.render = editorHtml;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, sandbox);
const vscodeHtml = sandbox.render({ cspSource: "'self'", asWebviewUri: uri => ({ toString: () => `/vscode/${uri}` }) },
  'transcript-state.js', 'scroll-diagnostics.js', 'performance-diagnostics.js', 'mermaid-bundle.js', 'main.js', 'style.css', 'chat-ui.js', 'chat-ui.css');
// Bundle the real private ChatView entry in memory; no production exports or public artifacts.
const fixture = await esbuild.build({ stdin: { contents: `
  import { ChatView } from './apps/pwa/src/view.ts';
  globalThis.__callbacks = { running: [], status: [], approvals: [] };
  const view = new ChatView(document.querySelector('main'), async (...args) => {
    __callbacks.approvals.push(args); return true;
  }, value => __callbacks.running.push(value), text => __callbacks.status.push(text));
  globalThis.__fixture = { event: value => view.event(value),
    getViewState: () => view.viewingState, setViewState: value => { view.viewingState = value; } };
`, resolveDir: process.cwd(), sourcefile: 'process-disclosure-fixture.ts', loader: 'ts' },
  bundle: true, platform: 'browser', format: 'iife', write: false, logLevel: 'silent' });
const allowed = new Set(['main.js', 'style.css', 'transcript-state.js', 'scroll-diagnostics.js', 'performance-diagnostics.js', 'mermaid-bundle.js', 'chat-ui.js', 'chat-ui.css']);
const serverErrors = [];
const server = createServer((req, res) => { void (async () => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/vscode/') { res.setHeader('Content-Type', 'text/html'); res.end(vscodeHtml); return; }
  if (path === '/pwa-fixture/') {
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; img-src 'self' data:");
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/vscode/chat-ui.css"></head><body><main></main><script src="/pwa-fixture/view.js"></script></body></html>'); return;
  }
  if (path === '/pwa-fixture/view.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(fixture.outputFiles[0].contents); return; }
  const file = path.startsWith('/vscode/') ? path.slice('/vscode/'.length) : '';
  if (!allowed.has(file)) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(await readFile(`vscode/media/${file}`));
})().catch(error => { serverErrors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('Fixture failed'); }); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const errors = [];
let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  async function open(host, restored = {}) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(`${host}: ${error.message}`));
    await page.addInitScript(restored => {
      globalThis.__savedState = restored;
      globalThis.__hostPosts = [];
      globalThis.acquireVsCodeApi = () => ({ getState: () => globalThis.__savedState,
        setState: state => { globalThis.__savedState = structuredClone(state); },
        postMessage: value => globalThis.__hostPosts.push(value) });
    }, restored);
    await page.goto(base + (host === 'vscode' ? '/vscode/' : '/pwa-fixture/'));
    await page.waitForFunction(host => host === 'vscode' ? globalThis.__hostPosts.some(m => m.type === 'ready') : !!globalThis.__fixture, host);
    if (host === 'pwa') await page.evaluate(state => __fixture.setViewState(state), restored);
    return page;
  }
  async function send(page, host, type, value) {
    await page.evaluate(({ host, type, value }) => {
      if (host === 'pwa') __fixture.event({ type: type === 'assistantRender' ? 'assistantSnapshot' : type,
        args: type === 'assistantStart' ? [value.turn, value.step] : [value] });
      else window.dispatchEvent(new MessageEvent('message', { data: type === 'process' ? { type, event: value }
        : type === 'assistantRender' ? { type, text: value } : { type, ...value } }));
    }, { host, type, value });
  }
  const initial = [
    { type: 'turn-start', turn: 1, time: 1 },
    { type: 'reasoning', turn: 1, step: 1, id: 'A', append: false, text: 'First note' },
    { type: 'reasoning', turn: 1, step: 1, id: 'B', append: false, text: 'Second note' },
    { type: 'status', kind: 'reasoning-token-progress', turn: 1, step: 1, id: 'estimated', basis: 'estimated', deltaTokens: 200 },
    { type: 'status', kind: 'reasoning-token-progress', turn: 1, step: 1, id: 'reported', basis: 'reported', totalTokens: 516 },
  ];
  // Native toggle delivery is asynchronous. Drain rendering frames rather than sleeping.
  const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  // Old shells persisted native automatic opens as if they were manual choices.
  const legacy = await open('vscode', { version: 3,
    disclosures: { 'turn:1': true, 'turn:1:process:1': true, 'turn:1:reasoning:A': true },
    processOpenByTurn: { '1': true } });
  for (const event of initial) await send(legacy, 'vscode', 'process', event);
  await send(legacy, 'vscode', 'assistantStart', { turn: 1, step: 1 });
  await send(legacy, 'vscode', 'assistantRender', 'Restored historical answer');
  await settle(legacy);
  assert.equal(await legacy.locator('details.turn-process').first().evaluate(node => node.open), false,
    'vscode: legacy automatic opens must not override historical collapse');
  const migrated = await legacy.evaluate(() => __savedState);
  assert.equal(migrated.disclosurePolicyVersion, 1, 'vscode: migration saves explicit disclosure policy');
  assert.equal(migrated.disclosures['turn:1:reasoning:A'], true, 'vscode: legacy inner choice is retained');
  await legacy.locator('details.turn-process').first().locator(':scope > summary').click();
  await settle(legacy);
  const reopenedState = await legacy.evaluate(() => __savedState);
  assert.equal(reopenedState.disclosurePolicyVersion, 1);
  await legacy.close();
  // Both explicit new-policy state and an actual post-migration click survive replay.
  for (const restored of [
    { version: 3, disclosurePolicyVersion: 1, disclosures: { 'turn:1': true, 'turn:1:process:1': true } },
    reopenedState,
  ]) {
    const marked = await open('vscode', restored);
    for (const event of initial) await send(marked, 'vscode', 'process', event);
    await send(marked, 'vscode', 'assistantStart', { turn: 1, step: 1 });
    await send(marked, 'vscode', 'assistantRender', 'Restored historical answer');
    await settle(marked);
    assert.equal(await marked.locator('details.turn-process').first().evaluate(node => node.open), true,
      'vscode: current-policy manual reopen survives historical replay');
    await marked.close();
  }
  console.log('vscode: legacy automatic-open migration and marked manual-open roundtrip passed');
  for (const host of ['vscode', 'pwa']) {
    const page = await open(host);
    const process = event => send(page, host, 'process', event);
    for (const event of initial) await process(event);
    await page.waitForFunction(() => { const root = document.querySelector('details.turn-process'); return root?.open && root.textContent.includes('Second note'); });
    await settle(page);
    const root = page.locator('details.turn-process').first();
    await page.evaluate(() => { globalThis.__originalRoot = document.querySelector('details.turn-process'); });
    const header = () => root.locator(':scope > summary').innerText();
    assert.match(await header(), /516.*reported.*tokens/i, host);
    assert.match(await header(), /2 notes/i, host);
    assert.doesNotMatch(await header(), /716/);
    await send(page, host, 'assistantStart', { turn: 1, step: 1 });
    for (const text of ['', '   \n']) {
      await send(page, host, 'assistantRender', text);
      await settle(page);
      assert.equal(await root.evaluate(node => node.open), true, `${host}: blank output must not collapse`);
    }
    await send(page, host, 'assistantRender', 'Visible answer');
    await page.waitForFunction(() => !document.querySelector('details.turn-process').open);
    await settle(page);
    assert.equal(await page.evaluate(() => __originalRoot === document.querySelector('details.turn-process')), true);
    assert.match(await header(), /516.*reported.*tokens/i);
    assert.match(await header(), /2 notes/i);
    await root.locator(':scope > summary').click();
    await page.waitForFunction(() => document.querySelector('details.turn-process').open);
    await settle(page);
    const saved = () => page.evaluate(host => host === 'vscode' ? __savedState.disclosures : __fixture.getViewState(), host);
    assert.ok(Object.values(await saved()).includes(true), `${host}: real click must save open choice`);
    await send(page, host, 'assistantRender', 'Visible answer grows');
    await settle(page);
    assert.equal(await root.evaluate(node => node.open), true, `${host}: manual reopen survives streaming`);
    await root.locator(':scope > summary').click();
    await settle(page);
    assert.equal(await root.evaluate(node => node.open), false);
    const manualState = await saved();
    assert.ok(Object.values(manualState).includes(false), `${host}: manual close persisted`);
    await process({ type: 'status', kind: 'reasoning-token-progress', turn: 1, step: 1, id: 'reported', basis: 'reported', totalTokens: 520, retroactive: true });
    await settle(page);
    assert.equal(await root.evaluate(node => node.open), false);
    await process({ type: 'tool-call', turn: 1, callId: 'tool', name: 'read', summary: 'Read fixture', detail: '{}' });
    await page.waitForFunction(() => document.querySelectorAll('details.turn-process').length === 2);
    assert.equal(await root.evaluate(node => node.open), false, `${host}: new work must not reopen prior segment`);
    const next = page.locator('details.turn-process').nth(1);
    assert.equal(await next.evaluate(node => node.open), true, `${host}: next work opens by default`);
    await next.locator(':scope > summary').click();
    await settle(page);
    await process({ type: 'tool-result', turn: 1, callId: 'tool', detail: 'Done', isError: false });
    await settle(page);
    assert.equal(await next.evaluate(node => node.open), false, `${host}: manual active close survives completion`);
    assert.doesNotMatch(await next.locator(':scope > summary').innerText(), /1 running/i, `${host}: completed tool is not running`);
    const cold = await open(host, host === 'vscode' ? await page.evaluate(() => __savedState) : manualState);
    for (const event of initial) await send(cold, host, 'process', event);
    await settle(cold);
    assert.equal(await cold.locator('details.turn-process').first().evaluate(node => node.open), false, `${host}: cold manual restore`);
    await cold.close();
    const approvalPage = await open(host);
    const approvalProcess = event => send(approvalPage, host, 'process', event);
    if (host === 'vscode') await send(approvalPage, host, 'connected', {});
    await approvalProcess(initial[0]);
    await approvalProcess({ type: 'tool-call', turn: 1, callId: 'approval-tool', name: 'write', summary: 'Write fixture', detail: '{}' });
    await approvalProcess({ type: 'approval-asked', turn: 1, id: 'approval', callId: 'approval-tool', toolName: 'write' });
    await approvalProcess({ type: 'approval-pending', turn: 1, token: '00000000-0000-4000-8000-000000000001', callId: 'approval-tool', toolName: 'write', state: 'answerable' });
    await send(approvalPage, host, 'assistantStart', { turn: 1, step: 1 });
    await send(approvalPage, host, 'assistantRender', 'Approval still needs a decision');
    await settle(approvalPage);
    const approvalRoot = approvalPage.locator('details.turn-process').first();
    assert.equal(await approvalRoot.evaluate(node => node.open), true, `${host}: pending approval remains accessible`);
    await approvalPage.getByRole('button', { name: 'Allow once', exact: true }).click();
    await approvalPage.waitForFunction(host => host === 'vscode'
      ? __hostPosts.some(value => value.type === 'answerApproval') : __callbacks.approvals.length === 1, host);
    await approvalProcess({ type: 'approval-decided', turn: 1, id: 'approval', outcome: 'allowed-once' });
    assert.equal(await approvalPage.locator('.approval-panel button').count(), 0);
    await approvalPage.close();
    await page.close();
    console.log(`${host}: native defaults, stable nodes, token replacement, notes, manual choices, tools and cold restore passed`);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(serverErrors, []);
  await context.close();
} finally {
  await browser?.close();
  await new Promise(done => server.close(done));
}
