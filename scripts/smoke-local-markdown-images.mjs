#!/usr/bin/env node
/** Actual VS Code shell smoke for host-loaded local Markdown images and inert remote sources. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw Error('Provide explicit Playwright and browser paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const source = await readFile('vscode/src/extension.ts', 'utf8');
const sandbox = { randomBytes };
vm.runInNewContext(ts.transpileModule(source.slice(source.indexOf('function editorHtml(')) + '\nglobalThis.render = editorHtml;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
const html = sandbox.render({ cspSource: "'self'", asWebviewUri: uri => ({ toString: () => `/vscode/${uri}` }) }, 'transcript-state.js', 'scroll-diagnostics.js',  'mermaid-bundle.js', 'main.js', 'style.css', 'chat-ui.js', 'chat-ui.css');
const allowed = new Set(['main.js', 'style.css', 'transcript-state.js', 'scroll-diagnostics.js',  'mermaid-bundle.js', 'chat-ui.js', 'chat-ui.css']);
const server = createServer((req, res) => { void (async () => {
  if (req.url === '/vscode/') { res.setHeader('Content-Type', 'text/html'); res.end(html); return; }
  const name = new URL(req.url, 'http://localhost').pathname.replace('/vscode/', '');
  if (!allowed.has(name)) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(await readFile(`vscode/media/${name}`));
})().catch(() => res.writeHead(500).end()); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage(); const errors = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (!request.url().startsWith('blob:') && !request.url().startsWith(`http://127.0.0.1:${server.address().port}/`)) external.push(request.url()); });
  await page.addInitScript(() => { window.__hostPosts = []; window.acquireVsCodeApi = () => ({ getState: () => ({}), setState: () => {}, postMessage: message => window.__hostPosts.push(message) }); });
  await page.goto(`http://127.0.0.1:${server.address().port}/vscode/`);
  await page.waitForFunction(() => window.__hostPosts.some(message => message.type === 'ready'));
  const send = message => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message })), message);
  await send({ type: 'session', sessionId: '00000000-0000-4000-8000-000000000001' });
  await send({ type: 'process', event: { type: 'turn-start', turn: 1, time: 1 } });
  await send({ type: 'assistantStart', turn: 1, step: 1 });
  const markdown = '![Local preview](<workdir/image with spaces.png>)\n\n[Open image](<workdir/image with spaces.png>)\n\n![Remote must remain inert](https://untrusted.example/tracker.png)';
  await send({ type: 'assistantRender', text: markdown });
  await page.waitForFunction(() => window.__hostPosts.some(message => message.type === 'loadMarkdownImage'));
  const request = await page.evaluate(() => window.__hostPosts.find(message => message.type === 'loadMarkdownImage'));
  assert.equal(request.path, 'workdir/image with spaces.png');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aQAAAABJRU5ErkJggg==';
  await send({ type: 'markdownImageLoaded', requestId: request.requestId, image: { mediaType: 'image/png', data } });
  await page.waitForFunction(() => [...document.querySelectorAll('.message.assistant img')].some(image => image.complete && image.naturalWidth === 1));
  const first = await page.locator('.message.assistant img').first().getAttribute('src');
  assert.ok(first.startsWith('blob:'));
  await page.locator('.message.assistant img').first().evaluate(node => { window.__originalMarkdownImage = node; });
  await send({ type: 'assistantRender', text: markdown + '\n\nMore text after the image.' });
  await page.waitForFunction(() => document.body.textContent.includes('More text after the image.'));
  assert.equal(await page.evaluate(() => document.querySelector('.message.assistant img') === window.__originalMarkdownImage), true);
  assert.equal(await page.evaluate(() => window.__hostPosts.filter(message => message.type === 'loadMarkdownImage').length), 1);
  await page.getByRole('link', { name: 'Open image', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__hostPosts.some(message => message.type === 'openFile' && message.path === 'workdir/image with spaces.png')), true);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  await send({ type: 'resetTranscript' });
  assert.equal(await page.locator('.message.assistant img').count(), 0);
  console.log('Local Markdown image displayed via Blob, stable through streaming, explicit file link dispatched, external image never fetched.');
} finally { await browser?.close(); await new Promise(done => server.close(done)); }
