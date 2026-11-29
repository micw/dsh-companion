#!/usr/bin/env node
/** Fixture-only production webview reconnect smoke; never contacts a DSH runtime. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide --playwright <module> --browser <executable>');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const extension = await readFile(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
const sandbox = { randomBytes };
vm.runInNewContext(ts.transpileModule(extension.slice(extension.indexOf('function editorHtml(')) + '\nglobalThis.render = editorHtml;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
const assets = ['transcript-state.js', 'scroll-diagnostics.js', 'performance-diagnostics.js', 'mermaid-bundle.js', 'main.js', 'style.css', 'chat-ui.js', 'chat-ui.css'];
const html = sandbox.render({ cspSource: "'self'", asWebviewUri: uri => ({ toString: () => '/' + uri }) }, ...assets);
const server = createServer((req, res) => { void (async () => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (!name) { res.setHeader('content-type', 'text/html'); res.end(html); return; }
  if (!assets.includes(name)) { res.writeHead(404).end(); return; }
  res.setHeader('content-type', name.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(await readFile(new URL('../vscode/media/' + name, import.meta.url)));
})().catch(() => res.writeHead(500).end()); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.__posts = []; window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: message => window.__posts.push(message) }); });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.__posts.some(message => message.type === 'ready'));
  const send = message => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message })), message);
  // A fork draft allows composer testing without inventing a provider/model catalog.
  await send({ type: 'forkDraft', draft: { draftId: '11111111-1111-4111-8111-111111111111', sourceSessionId: 'fixture-source', atSeq: 42, sourceTitle: 'Fixture' } });
  await send({ type: 'connected' });
  await send({ type: 'backendConnection', phase: 'connected', ready: false });
  await page.locator('#prompt').fill('Preserved offline draft');
  await page.locator('#prompt').press('Enter');
  assert.equal(await page.locator('#send').isDisabled(), true);
  assert.equal(await page.locator('#prompt').inputValue(), 'Preserved offline draft');
  assert.equal(await page.evaluate(() => window.__posts.filter(message => message.type === 'submit').length), 0);
  await send({ type: 'backendConnection', phase: 'connected', ready: true });
  await page.locator('#send').click();
  const requestId = await page.evaluate(() => window.__posts.find(message => message.type === 'submit')?.requestId);
  assert.ok(requestId);
  await send({ type: 'sending', value: false });
  await send({ type: 'submissionFailed', requestId, disposition: 'unconfirmed' });
  await send({ type: 'backendConnection', phase: 'disconnected', ready: false });
  await send({ type: 'backendConnection', phase: 'connected', ready: true });
  assert.match(await page.locator('#status').textContent(), /last message was not confirmed/);
  assert.equal(await page.evaluate(() => window.__posts.filter(message => message.type === 'submit').length), 1);
  assert.equal(await page.locator('#prompt').inputValue(), 'Preserved offline draft');
  await send({ type: 'submissionObserved', requestId });
  assert.doesNotMatch(await page.locator('#status').textContent(), /not confirmed/);
  assert.deepEqual(errors, []);
  console.log('Production webview fixture: reconnect preserves drafts and never replays submissions.');
} finally { await browser?.close(); await new Promise(done => server.close(done)); }
