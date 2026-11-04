#!/usr/bin/env node
/** Isolated browser pause + gateway replacement test; never opens a production DSH Session. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createGateway } from '../apps/gateway/dist/gateway.mjs';
import { startConnector, connectorConfig } from '../packages/runtime-connector/src/transport.mjs';
import { createAdapter } from '../packages/runtime-connector/lib/adapter.mjs';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide explicit browser paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const root = await mkdtemp(join(tmpdir(), 'dsh-auth-recovery-'));
const port = 18192, base = `http://127.0.0.1:${port}/dsh`, token = 'isolated-auth-recovery-token-32bytes';
const config = { token, publicUrl: base, host: '127.0.0.1', port, staticDir: resolve('apps/pwa/dist'), authStateFile: join(root, 'auth', 'sessions.json') };
let gateway = createGateway(config); await gateway.listen(); let browser, prompts = 0;
const connector = startConnector(connectorConfig({ gatewayUrl: base, token, runtimeId: 'recovery', name: 'Recovery fixture' }), async emit => createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'fixture', clientModule: '/fixture', emit }, {
  browser: async () => ({ snapshot: () => ({ sessions: [{ sessionId: 'existing', title: 'Recovery session', running: false }] }), refresh: async () => {}, dispose: async () => {} }),
  chat: async (_options, sessionId, sink) => { sink.reset(); sink.history('assistant', 'Recovered canonical transcript'); sink.historyState(false); return { prompt: async () => { prompts++; }, cancel: async () => {}, loadOlder: async () => {}, answerApproval: () => false, dispose: () => {} }; },
}));
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base); await page.locator('#token').fill(token); await page.locator('#login').evaluate(form => form.requestSubmit());
  await page.locator('#menu-toggle').click(); await page.locator('[data-runtime-id="recovery"]').click(); await page.locator('[data-session-id="existing"]').click();
  await page.getByText('Recovered canonical transcript', { exact: true }).waitFor();
  await page.locator('#composer').fill('Unsent pause draft');
  const cookies = await context.cookies(); const cookie = cookies.find(cookie => cookie.name === 'dsh_gateway'); assert.ok(cookie && cookie.httpOnly && cookie.expires > Date.now() / 1000 + 20 * 86400);
  await context.setOffline(true);
  await gateway.close(); gateway = createGateway(config); await gateway.listen();
  await context.setOffline(false); await page.evaluate(() => { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => !document.getElementById('send').disabled && document.querySelector('.message.assistant .body')?.textContent.includes('Recovered canonical transcript'), { timeout: 45000 });
  assert.equal(await page.locator('#login').isHidden(), true); assert.equal(await page.locator('#composer').inputValue(), 'Unsent pause draft');
  assert.equal(await page.locator('#session').inputValue(), 'existing'); assert.equal(prompts, 0);
  const identity = await page.evaluate(async () => (await fetch('./api/me', { credentials: 'same-origin', cache: 'no-store' })).status); assert.equal(identity, 200);
  assert.deepEqual(errors, []);
  console.log('Durable token login and mobile pause/restart recovery passed: no new login, preserved draft/selection, no mutation replay.');
} finally {
  await browser?.close(); await connector.stop(); await gateway.close();
  assert.ok(root.startsWith(join(tmpdir(), 'dsh-auth-recovery-'))); await rm(root, { recursive: true, force: true });
}
