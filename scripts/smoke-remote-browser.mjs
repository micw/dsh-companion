#!/usr/bin/env node
/** Explicit real-browser mobile-viewport smoke; all backend traffic is an isolated fixture. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { createGateway } from '../apps/gateway/dist/gateway.mjs';
import { connectorConfig, startConnector } from '../packages/runtime-connector/src/transport.mjs';
import { createAdapter } from '../packages/runtime-connector/lib/adapter.mjs';

const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' }, screenshot: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide explicit --playwright <module> and --browser <executable>');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const reserve = createServer(); await new Promise(done => reserve.listen(0, '127.0.0.1', done));
const port = reserve.address().port; await new Promise(done => reserve.close(done));
const url = `http://127.0.0.1:${port}/dsh`;
const token = 'isolated-browser-fixture-token-only-32bytes';
const gateway = createGateway({ token, publicUrl: url, port, host: '127.0.0.1', staticDir: resolve('apps/pwa/dist') });
await gateway.listen();
let promptCount = 0, stopCount = 0, approvalCount = 0;
const connector = startConnector(connectorConfig({ gatewayUrl: url, token, runtimeId: 'fixture', name: 'Isolated Runtime' }), async emit => createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'fixture', clientModule: '/fixture', emit }, {
  browser: async () => ({ snapshot: () => ({ sessions: [{ sessionId: 'session-fixture', title: 'Existing session', running: false }] }), refresh: async () => {}, dispose: async () => {} }),
  chat: async (_options, sessionId, sink) => {
    sink.sessionCreated(sessionId); sink.reset(); sink.history('user', 'Existing question'); sink.history('assistant', 'Existing **answer**');
    sink.history('assistant', '```mermaid\ngraph TD\nA-->B\n```', 3, 1, 1);
    sink.process({ type: 'turn-summary', turn: 1, summary: { completedAt: 4, runMs: 1200, reason: 'completed', usage: { uncachedInputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
    sink.process({ type: 'turn-start', turn: 2, time: 5 });
    sink.process({ type: 'tool-call', turn: 2, callId: 'before-text', name: 'read', detail: 'before.ts' });
    sink.history('assistant', 'Intermediate restored text', 6);
    sink.process({ type: 'tool-call', turn: 2, callId: 'after-text', name: 'read', detail: 'after.ts' });
    sink.process({ type: 'turn-end', turn: 2, time: 7, reason: 'completed' });
    sink.modelSelection({ provider: 'fixture', model: 'browser' }); sink.historyState(false);
    return {
      prompt: async (text, requestId) => {
        promptCount++; sink.userCommitted(requestId, text, Date.now(), 1, 1);
        sink.running(true); sink.assistantStart(1, 1); sink.assistantDelta('Live answer');
        sink.process({ type: 'approval-pending', turn: 1, token: 'once', toolName: 'edit', callId: 'edit-1', state: 'answerable' });
      },
      cancel: async () => { stopCount++; sink.running(false); }, loadOlder: async () => {},
      answerApproval: (value, outcome) => { if (value !== 'once') return false; approvalCount++;
        sink.process({ type: 'approval-pending', turn: 1, token: 'once', toolName: 'edit', state: 'closed' }); return true; },
      dispose: () => {},
    };
  },
}));
let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage(); const errors = []; let diagramRequests = 0;
  page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/mermaid.js')) diagramRequests++; });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  assert.equal(new URL(page.url()).pathname, '/dsh/');
  assert.equal(diagramRequests, 0, 'Mermaid is not downloaded before a diagram is displayed');
  await page.locator('#token').fill(token); await page.locator('#login').evaluate(form => form.requestSubmit());
  await page.locator('#menu-toggle').click();
  await page.locator('#runtime-list button[data-runtime-id="fixture"]').click();
  await page.locator('#session-list button[data-session-id="session-fixture"]').waitFor();
  await page.locator('#session-filter').fill('no-match');
  assert.equal(await page.locator('#session-list button[data-session-id]').count(), 0);
  await page.locator('#session-filter').fill('existing');
  await page.locator('#session-list button[data-session-id="session-fixture"]').click();
  assert.equal(await page.locator('#menu-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByText('Existing answer', { exact: true }).waitFor();
  const split = await page.evaluate(() => {
    const before = document.querySelector('[data-call-id="before-text"]').closest('.turn-process');
    const after = document.querySelector('[data-call-id="after-text"]').closest('.turn-process');
    const text = [...document.querySelectorAll('.message.assistant')].find(node => node.querySelector('.body').textContent.trim() === 'Intermediate restored text');
    return { separate: before !== after, textAfterFirst: before.nextElementSibling === text, processAfterText: text.nextElementSibling === after };
  });
  assert.deepEqual(split, { separate: true, textAfterFirst: true, processAfterText: true }, 'restored intermediate assistant text must split process sections chronologically');
  const placeholder = await page.locator('.turn-process[data-turn="1"]').evaluate(node => ({ empty: node.querySelector('.process-rows').childElementCount === 0, height: node.getBoundingClientRect().height }));
  assert.equal(placeholder.empty, true); assert.equal(placeholder.height, 0, 'empty turn bookkeeping must not appear as a visible Process panel');
  await page.waitForFunction(() => document.querySelector('.mermaid-block')?.classList.contains('mermaid-rendered'));
  assert.equal(diagramRequests, 1);
  const diagram = await page.locator('.mermaid-diagram').evaluate(image => ({ width: image.naturalWidth, height: image.naturalHeight }));
  assert.ok(diagram.width > 0 && diagram.width < 300 && diagram.height > diagram.width, 'responsive SVG image must retain its intrinsic viewBox ratio');
  assert.equal(await page.locator('#history').isDisabled(), true);
  await page.getByText('Session info', { exact: true }).click();
  await page.getByText('fixture/browser', { exact: true }).waitFor();
  await page.locator('#composer').fill('Mobile follow-up'); await page.locator('#send').click();
  await page.getByText('Live answer', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), '');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.approval-panel button').length === 0);
  await page.locator('#stop').click();
  await page.waitForFunction(() => document.querySelector('#stop').disabled);
  await page.locator('#composer').fill('Unsent mobile draft');
  await page.locator('#reconnect').click();
  await page.getByText('Existing answer', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), 'Unsent mobile draft');
  assert.equal(promptCount, 1); assert.equal(stopCount, 1); assert.equal(approvalCount, 1);
  assert.deepEqual(errors, []);
  const manifest = await page.evaluate(async () => (await fetch('./manifest.webmanifest')).json());
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some(icon => icon.sizes === '192x192' && icon.type === 'image/png'));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const cookies = await context.cookies(); assert.ok(cookies.some(cookie => cookie.name === 'dsh_gateway' && cookie.httpOnly));
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => localStorage.getItem(key)?.includes('isolated-browser-fixture-token'))), false);
  if (values.screenshot) await page.screenshot({ path: resolve(values.screenshot), fullPage: true });
  console.log('Real Chromium mobile-viewport gateway/PWA smoke passed');
} finally { await browser?.close(); await connector.stop(); await gateway.close(); }
