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
let promptCount = 0, stopCount = 0, approvalCount = 0, historyCount = 0;
const connector = startConnector(connectorConfig({ gatewayUrl: url, token, runtimeId: 'fixture', name: 'Isolated Runtime' }), async emit => createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'fixture', clientModule: '/fixture', emit }, {
  browser: async () => ({
    snapshot: () => ({ sessions: [{ sessionId: 'session-fixture', title: 'Existing session', running: false }] }),
    search: async query => ({ items: query === 'kulki' ? [{ sessionId: 'session-fixture', snippet: 'Kulki in history', titleMatch: false }] : [], hasMore: false, indexing: false }),
    refresh: async () => {}, dispose: async () => {},
  }),
  chat: async (_options, sessionId, sink) => {
    sink.sessionCreated(sessionId); sink.reset(); sink.history('user', 'Existing question'); sink.history('assistant', 'Existing **answer**');
    sink.history('assistant', '```mermaid\ngraph TD\nA-->B\n```', 3, 1, 1);
    sink.history('assistant', 'Inline $x^2$\n\n```math\n\\sqrt{2}\n```', 3, 1, 2);
    sink.process({ type: 'turn-summary', turn: 1, summary: { completedAt: 4, runMs: 1200, reason: 'completed', usage: { uncachedInputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
    sink.process({ type: 'turn-start', turn: 2, time: 5 });
    sink.process({ type: 'tool-call', turn: 2, callId: 'before-text', name: 'read', detail: 'before.ts' });
    sink.history('assistant', 'Intermediate restored text', 6);
    sink.process({ type: 'tool-call', turn: 2, callId: 'after-text', name: 'read', detail: 'after.ts' });
    sink.process({ type: 'turn-end', turn: 2, time: 7, reason: 'completed' });
    sink.modelCatalog({ default: { provider: 'fixture', model: 'browser' }, routableProviders: ['fixture'], failures: [], groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: 'browser', name: 'Browser' }, { id: 'alternate', name: 'Alternate', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }] }] });
    sink.modelSelection({ provider: 'fixture', model: 'browser' }); sink.historyState(true);
    let queued = []; let active = false;
    return {
      prompt: async (text, requestId, mode) => {
        promptCount++;
        if (active && mode === 'queue') { queued.push({ id: `queued-${promptCount}`, requestId, sourceKind: 'user', text, textOnly: true, images: [], takeBackAvailable: true, placement: 'queued' }); sink.queue(queued); return; }
        active = true; sink.userCommitted(requestId, text, Date.now(), 1, 1);
        sink.running(true); sink.assistantStart(1, 1); sink.assistantDelta('Live answer');
        sink.process({ type: 'approval-pending', turn: 1, token: 'once', toolName: 'edit', callId: 'edit-1', state: 'answerable' });
      },
      selectModel: async selection => { sink.modelSelection(selection); },
      cancel: async () => { active = false; stopCount++; sink.running(false); },
      stopAndClearQueue: async () => { const removed = queued; queued = []; active = false; stopCount++; sink.running(false); sink.queue([]); return { removed, failed: 0, cancelFailed: false }; },
      removeQueued: async (id, takeBack) => { const item = queued.find(item => item.id === id); if (!item) throw new Error('No pending item'); queued = queued.filter(item => item.id !== id); sink.queue(queued); return item; },
      steerQueued: async id => { const item = queued.find(item => item.id === id); if (!item) throw new Error('No pending item'); item.placement = 'steering'; sink.queue(queued); },
      loadOlder: async () => { historyCount++; sink.historyPrependStart(); for (let i = 0; i < 8; i++) sink.history('user', `Older fixture message ${i}`); sink.historyPrependEnd(); sink.historyState(false); },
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
  await page.locator('#session-filter').fill('kulki');
  await page.getByText('Message: Kulki in history', { exact: true }).waitFor({ timeout: 5000 });
  await page.locator('#session-filter').fill('XIST');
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
  assert.equal(await page.locator('#composer-toolbar #steer').count(), 0);
  assert.equal(await page.locator('#send').evaluate(node => getComputedStyle(node).borderRadius), '5px', 'send remains rectangular instead of an oval');
  await page.waitForFunction(() => document.querySelector('.mermaid-block')?.classList.contains('mermaid-rendered'));
  assert.equal(diagramRequests, 1);
  await page.locator('.math-inline .katex').waitFor();
  await page.locator('.math-block .katex').waitFor();
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.endsWith('/math.js')).length), 1);
  assert.ok(await page.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).length > 0));
  const diagram = await page.locator('.mermaid-diagram').evaluate(image => ({ width: image.naturalWidth, height: image.naturalHeight }));
  assert.ok(diagram.width > 0 && diagram.width < 300 && diagram.height > diagram.width, 'responsive SVG image must retain its intrinsic viewBox ratio');
  assert.equal(await page.locator('#history,#latest').count(), 0, 'history/follow actions are not composer toolbar buttons');
  assert.equal(historyCount, 0, 'initial replay must not trigger an uncontrolled history crawl');
  await page.locator('#chat').hover();
  const readingAnchor = await page.locator('#chat').evaluate(node => { node.scrollTop = 0; return node.firstElementChild.getBoundingClientRect().top; });
  await page.mouse.wheel(0, -1);
  await page.getByText('Older fixture message 0', { exact: true }).waitFor();
  const retainedAnchor = await page.locator('.message.user').filter({ hasText: 'Existing question' }).evaluate(node => node.getBoundingClientRect().top);
  assert.ok(Math.abs(retainedAnchor - readingAnchor) <= 2, 'older history prepend must preserve the visible reading anchor');
  assert.equal(historyCount, 1, 'scrolling up requests one older page');
  await page.getByRole('button', { name: 'Go to latest and follow', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Go to latest and follow', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#scroll-bottom').hidden);
  assert.equal(await page.locator('#chat').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight <= 24), true);
  assert.ok(await page.locator('#chat').evaluate(node => node.getBoundingClientRect().height > innerHeight * .65), 'composer chrome must leave at least 65% of the mobile viewport for transcript content');
  assert.equal(await page.locator('footer,.sidebar-note,.header-note').count(), 0);
  await page.getByRole('button', { name: 'Session information', exact: true }).click();
  await page.getByText('fixture/browser', { exact: true }).waitFor();
  assert.equal(await page.getByText(/Read-only\. Session/).count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#session-info-panel').isHidden(), true);
  const compact = await page.evaluate(() => {
    const size = selector => [...document.querySelectorAll(selector)].map(node => ({ height: node.getBoundingClientRect().height, font: parseFloat(getComputedStyle(node).fontSize) }));
    return { copy: size('.message-copy,.message-copy-html,.copy-code'), stats: size('.stat-trigger'), footer: document.querySelector('.turn-summary-footer').getBoundingClientRect().height };
  });
  assert.ok(compact.copy.every(button => button.height <= 32 && button.font <= 13), 'secondary copy actions must not inherit large shell/touch buttons');
  assert.ok(compact.stats.every(button => button.height <= 32 && button.font <= 13), 'turn-end statistics must remain compact on mobile');
  assert.ok(compact.footer <= 36, 'closed turn-end statistics should remain a compact row');
  await page.reload();
  await page.getByText('Existing answer', { exact: true }).waitFor();
  assert.equal(await page.locator('#runtime').inputValue(), 'fixture');
  assert.equal(await page.locator('#session').inputValue(), 'session-fixture');
  assert.equal(promptCount, 0); assert.equal(stopCount, 0); assert.equal(approvalCount, 0);
  const reopened = await context.newPage();
  await reopened.goto(url + '/');
  await reopened.getByText('Existing answer', { exact: true }).waitFor();
  assert.equal(await reopened.locator('#runtime').inputValue(), 'fixture');
  assert.equal(await reopened.locator('#session').inputValue(), 'session-fixture');
  assert.equal(promptCount, 0, 'new app window restores only canonical read state');
  await reopened.close();
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktopControls = await page.locator('.message-copy,.message-copy-html,.stat-trigger').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  assert.ok(desktopControls.every(height => height <= 28), 'desktop transcript actions must also remain compact');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#model-trigger').click();
  await page.locator('#model-search').fill('Alternate');
  await page.locator('#model-options').getByRole('button', { name: 'Alternate', exact: true }).click();
  await page.locator('#effort-options').getByRole('button', { name: 'High', exact: true }).click();
  assert.match(await page.locator('#model-trigger').textContent(), /Browser/, 'trigger remains the committed selection until Apply');
  await page.locator('#model-apply').click();
  await page.waitForFunction(() => document.querySelector('#model-status').textContent.includes('Alternate') && !document.querySelector('#model').disabled);
  await page.locator('#composer').fill('Mobile follow-up'); await page.locator('#send').click();
  await page.getByText('Live answer', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), '');
  await page.getByRole('button', { name: 'Allow once', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.approval-panel button').length === 0);
  await page.locator('#composer').fill('Queued while running'); await page.locator('#send').click();
  await page.locator('#queue-preview').getByText('Queued: Queued while running', { exact: true }).waitFor();
  await page.locator('#queue-preview').getByRole('button', { name: 'Remove', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#queue-preview').textContent.includes('Queued while running'));
  await page.locator('#composer').fill('Cleared at Stop'); await page.locator('#send').click();
  await page.locator('#queue-preview').getByText('Queued: Cleared at Stop', { exact: true }).waitFor();
  await page.locator('#stop').click();
  await page.waitForFunction(() => document.querySelector('#stop').disabled && !document.querySelector('#queue-preview').textContent.includes('Cleared at Stop'));
  await page.locator('#composer').fill('Unsent mobile draft');
  await page.locator('#reconnect').click();
  await page.getByText('Existing answer', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), 'Unsent mobile draft');
  assert.equal(promptCount, 3); assert.equal(stopCount, 1); assert.equal(approvalCount, 1);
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
