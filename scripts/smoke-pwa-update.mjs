#!/usr/bin/env node
/** Explicit two-version installed-shell smoke, isolated from running DSH Sessions. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { mkdtemp, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createGateway } from '../apps/gateway/dist/gateway.mjs';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide --playwright and --browser');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const root = await mkdtemp(tmpdir() + '/dsh-pwa-update-');
await cp('apps/pwa/dist', root, { recursive: true });
const first = JSON.parse(await readFile(root + '/version.json', 'utf8')).version;
const second = first === '1234567890abcdef' ? 'abcdef1234567890' : '1234567890abcdef';
const gateway = createGateway({ token: 'isolated-update-browser-token-32bytes', publicUrl: 'http://127.0.0.1:18189/dsh', port: 18189, host: '127.0.0.1', staticDir: root });
await gateway.listen(); let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:18189/dsh/');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.equal(await page.locator('#app-update').isHidden(), true);
  await page.locator('#composer').fill('Unsent update draft');
  await page.evaluate(() => { sessionStorage.setItem('dshCompanion:update-smoke', 'retained'); });
  for (const name of ['app.js', 'sw.js']) {
    const file = root + '/' + name; await writeFile(file, (await readFile(file, 'utf8')).replaceAll(first, second));
  }
  await writeFile(root + '/version.json', JSON.stringify({ version: second }));
  await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); document.dispatchEvent(new Event('visibilitychange')); });
  await page.locator('#app-update').waitFor();
  await page.locator('#app-update').click();
  await page.getByText('Copy your message before updating without a selected session.', { exact: true }).waitFor();
  assert.equal(await page.locator('#composer').inputValue(), 'Unsent update draft', 'unsaved unowned draft blocks reload');
  await page.locator('#composer').fill('');
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration()).waiting);
  await Promise.all([page.waitForEvent('load'), page.locator('#app-update').click()]);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('dshCompanion:update-smoke')), 'retained');
  assert.equal(await page.locator('#app-update').isHidden(), true);
  assert.deepEqual(errors, []);
  console.log('PWA version update smoke passed: explicit worker activation/reload, preserved tab storage, unsaved draft guard.');
} finally {
  await browser?.close(); await gateway.close();
  assert.ok(root.startsWith(tmpdir() + '/dsh-pwa-update-')); await rm(root, { recursive: true, force: true });
}
