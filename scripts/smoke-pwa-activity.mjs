#!/usr/bin/env node
/** Real mobile Chromium, built PWA and isolated gateway/connector; never sends a model prompt. */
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
const reserve = createServer();
await new Promise((done, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', done); });
const port = reserve.address().port;
await new Promise((done, reject) => reserve.close(error => error ? reject(error) : done()));
const url = `http://127.0.0.1:${port}/dsh`;
const token = 'isolated-activity-fixture-token-only-32bytes';
const gateway = createGateway({ token, publicUrl: url, port, host: '127.0.0.1', staticDir: resolve('apps/pwa/dist') });
let browser, connector, activeSink;
const sinks = new Map();
let promptCount = 0, mutationCount = 0;
try {
  await gateway.listen();
  connector = startConnector(connectorConfig({ gatewayUrl: url, token, runtimeId: 'fixture', name: 'Activity Fixture' }), async emit => createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'fixture', clientModule: '/fixture', emit }, {
    browser: async () => ({ snapshot: () => ({ sessions: ['s1', 's2'].map(sessionId => ({ sessionId, title: `Session ${sessionId}`, running: false })) }), refresh: async () => {}, dispose: async () => {} }),
    chat: async (_options, sessionId, sink) => {
      activeSink = sink; sinks.set(sessionId, sink);
      sink.sessionCreated(sessionId); sink.reset();
      for (let i = 0; i < 20; i++) sink.history('user', `Restored ${sessionId} message ${i}: ${'Transcript content. '.repeat(8)}`, i, 1, 1);
      sink.process({ type: 'turn-start', turn: 1, time: 1 });
      sink.process({ type: 'reasoning', turn: 1, id: 'old-reason', text: 'Past reasoning', append: false });
      sink.process({ type: 'tool-call', turn: 1, callId: 'old', name: 'read', detail: 'old.txt' });
      sink.process({ type: 'tool-result', turn: 1, callId: 'old', detail: 'Restored result', isError: false });
      sink.process({ type: 'turn-end', turn: 1, time: 2, reason: 'completed' });
      sink.historyState(false); sink.running(false);
      return {
        prompt: async () => { promptCount++; },
        selectModel: async () => { mutationCount++; },
        cancel: async () => { mutationCount++; },
        answerApproval: () => { mutationCount++; return false; },
        dispose: () => {},
      };
    },
  }));
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(() => {
    const Native = window.WebSocket;
    window.fixtureSockets = [];
    window.WebSocket = class extends Native { constructor(...args) { super(...args); window.fixtureSockets.push(this); } };
  });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.locator('#token').fill(token); await page.locator('#login').evaluate(form => form.requestSubmit());
  await page.locator('#menu-toggle').click();
  await page.locator('#runtime-list button[data-runtime-id="fixture"]').click();
  const activity = page.locator('#activity');
  const label = activity.locator('[data-activity-label]');
  const spinner = activity.locator('[data-activity-spinner]');
  const state = async (text, spinning = true) => {
    await page.waitForFunction(expected => document.querySelector('#activity [data-activity-label]')?.textContent.match(new RegExp(expected)), text.source);
    assert.equal(await spinner.isVisible(), spinning, `spinner for ${text}`);
    assert.equal(await page.locator('#composer').inputValue(), 'Unsent activity draft');
    assert.equal(promptCount, 0); assert.equal(mutationCount, 0);
  };
  await page.waitForFunction(() => document.querySelector('#activity [data-activity-label]')?.textContent === 'Choose a session');
  await page.locator('#session-list button[data-session-id="s1"]').click();
  await page.locator('#composer').fill('Unsent activity draft');
  await state(/^Connected$/, false);
  assert.equal(await activity.getAttribute('role'), 'status');
  assert.ok(await activity.getAttribute('data-state'), 'footer exposes stable state');
  assert.equal(await spinner.getAttribute('aria-hidden'), 'true');
  const geometry = () => page.evaluate(() => {
    const row = document.querySelector('#activity'), box = row.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, height: box.height, position: getComputedStyle(row).position,
      chatBottom: document.querySelector('#chat-frame').getBoundingClientRect().bottom,
      composerTop: document.querySelector('.composer').getBoundingClientRect().top,
      overflow: document.documentElement.scrollWidth > innerWidth };
  });
  const initial = await geometry();
  assert.notEqual(initial.position, 'fixed'); assert.ok(initial.height >= 20 && initial.height <= 24);
  assert.ok(initial.chatBottom <= initial.top + 1 && initial.bottom <= initial.composerTop + 1);
  assert.equal(initial.overflow, false);
  await page.locator('#chat').evaluate(node => { node.scrollTop = 0; });
  const scrolled = await geometry(); assert.ok(Math.abs(scrolled.top - initial.top) <= 1, 'only transcript scrolls; footer stays pinned in workspace');
  const notice = `Fixture actionable notice: ${'Inspect the connection and retry safely. '.repeat(8)}`;
  activeSink.status(notice);
  await page.waitForFunction(text => document.querySelector('#status').textContent.includes(text), notice);
  const noticeStyle = await page.locator('#status').evaluate(node => {
    const style = getComputedStyle(node), box = node.getBoundingClientRect();
    return { whiteSpace: style.whiteSpace, overflow: style.overflow, width: box.width, height: box.height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth };
  });
  assert.notEqual(noticeStyle.whiteSpace, 'nowrap'); assert.ok(noticeStyle.height > 30);
  assert.ok(noticeStyle.width <= 390 && noticeStyle.scrollWidth <= noticeStyle.clientWidth + 1, 'long actionable notice wraps without clipping');
  activeSink.running(true); activeSink.process({ type: 'turn-start', turn: 2, time: 3 });
  await state(/^Waiting for model/);
  activeSink.process({ type: 'status', turn: 2, id: 'tokens', step: 1, kind: 'reasoning-token-progress', basis: 'estimated', totalTokens: 123 });
  await state(/^Thinking/);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const motion = await spinner.evaluate(node => ({ name: getComputedStyle(node).animationName, duration: getComputedStyle(node).animationDuration }));
  assert.ok(motion.name === 'none' || motion.duration.split(',').every(value => parseFloat(value) === 0), 'reduced motion disables decorative animation');
  activeSink.assistantStart(2, 1); activeSink.assistantDelta('Fixture streamed response');
  await state(/^(Receiving|Streaming) response/);
  const process = event => activeSink.process({ turn: 2, ...event });
  process({ type: 'tool-call', callId: 'a', name: 'read', detail: 'fixture.txt' });
  process({ type: 'tool-call', callId: 'b', name: 'bash', detail: 'fixture-only' });
  await state(/^Running 2 tools/);
  process({ type: 'tool-call', callId: 'b', name: 'bash', detail: 'fixture-only' });
  await state(/^Running 2 tools/);
  process({ type: 'tool-result', callId: 'a', detail: 'Done', isError: false });
  await state(/^Running (bash|1 tool)/);
  process({ type: 'tool-result', turn: 1, callId: 'b', detail: 'Stale', isError: false });
  activeSink.status(notice + ' Stale-turn barrier.');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Stale-turn barrier.'));
  await state(/^Running (bash|1 tool)/);
  process({ type: 'tool-result', callId: 'b', detail: 'Fixture failure', isError: true });
  await state(/^Waiting for model/);
  assert.match((await page.locator('.turn-process[data-turn="2"]').allTextContents()).join('\n'), /failed/i);
  process({ type: 'approval-asked', id: 'approval', step: 2, toolName: 'edit', callId: 'edit0' });
  process({ type: 'approval-pending', token: 'fixture-approval', step: 2, toolName: 'edit', callId: 'edit0', state: 'answerable' });
  await state(/^Waiting for approval/, false);
  process({ type: 'approval-decided', id: 'approval', outcome: 'allowed-once' });
  await state(/^Waiting for model/);
  activeSink.running(false); activeSink.compacting(true);
  await state(/^Compacting context/);
  activeSink.compacting(false); activeSink.running(false);
  await state(/^Connected$/, false);
  assert.ok((await page.locator('#status').textContent()).includes(notice), 'activity never overwrites actionable notice');
  await page.locator('#menu-toggle').click();
  await page.locator('#session-list button[data-session-id="s2"]').click();
  // Finish the asynchronous selection handoff before editing the new Session draft.
  await page.waitForFunction(() => document.querySelector('#session').value === 's2'
    && document.querySelector('#activity').dataset.state === 'connected' && !document.querySelector('#send').disabled);
  await page.locator('#composer').fill('Unsent activity draft');
  await state(/^Connected$/, false);
  sinks.get('s1').running(true);
  sinks.get('s1').process({ type: 'tool-call', turn: 3, callId: 'stale', name: 'stale-tool', detail: 'Retired channel' });
  activeSink.status(notice + ' Retired-channel barrier.');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Retired-channel barrier.'));
  await state(/^Connected$/, false); assert.doesNotMatch(await label.textContent(), /stale-tool/);
  activeSink.status(notice);
  await page.waitForFunction(text => document.querySelector('#status').textContent.includes(text), notice);
  await context.setOffline(true);
  await page.evaluate(() => window.fixtureSockets.forEach(socket => socket.close()));
  await state(/^Reconnecting/);
  assert.ok((await page.locator('#status').textContent()).includes(notice), 'disconnect preserves actionable notice');
  assert.equal(await page.locator('#composer').inputValue(), 'Unsent activity draft');
  await context.setOffline(false);
  await state(/^Connected$/, false);
  await page.locator('#dismiss-status').click();
  assert.equal(await page.locator('#status').isVisible(), false);
  assert.equal(promptCount, 0); assert.equal(mutationCount, 0); assert.deepEqual(errors, []);
  if (values.screenshot) await page.screenshot({ path: resolve(values.screenshot), fullPage: true });
  console.log('Real Chromium mobile PWA activity smoke passed (zero prompts or mutations)');
} finally {
  await browser?.close(); await connector?.stop(); await gateway.close();
}
