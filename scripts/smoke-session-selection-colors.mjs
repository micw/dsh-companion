#!/usr/bin/env node
/** Theme-token contrast regression for actual session-search stylesheet; no VS Code host needed. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide explicit browser paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const css = await readFile('vscode/media/sessions.css', 'utf8');
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><style>' + css + '</style><button class="session active"><span class="session-head"><strong>Selected session</strong><span class="session-meta">10 minutes ago</span></span><span class="session-location">Workspace</span><span class="session-snippet">Selected preview</span></button><button class="session"><span class="session-meta">Inactive time</span><span class="session-snippet">Inactive preview</span></button>'); });
await new Promise(done => server.listen(0, '127.0.0.1', done)); let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${server.address().port}`);
  for (const theme of [
    { name: 'light', active: '#ffffff', activeBg: '#005fb8', inactive: '#202020', inactiveBg: '#e4e6eb', muted: '#666666' },
    { name: 'dark', active: '#ffffff', activeBg: '#04395e', inactive: '#eeeeee', inactiveBg: '#37373d', muted: '#999999' },
    { name: 'high-contrast', active: '#ffffff', activeBg: '#000000', inactive: '#ffff00', inactiveBg: '#000000', muted: '#cccccc' },
  ]) {
    await page.evaluate(theme => {
      const style = document.documentElement.style;
      for (const [key, value] of Object.entries({ '--vscode-list-activeSelectionForeground': theme.active, '--vscode-list-activeSelectionBackground': theme.activeBg, '--vscode-list-inactiveSelectionForeground': theme.inactive, '--vscode-list-inactiveSelectionBackground': theme.inactiveBg, '--vscode-descriptionForeground': theme.muted })) style.setProperty(key, value);
      document.querySelector('.session.active').blur();
    }, theme);
    const inspect = () => page.evaluate(() => {
      const selected = document.querySelector('.session.active');
      return { foreground: getComputedStyle(selected).color, children: [...selected.querySelectorAll('.session-meta,.session-location,.session-snippet')].map(node => getComputedStyle(node).color), background: getComputedStyle(selected).backgroundColor, muted: getComputedStyle(document.querySelector('.session:not(.active) .session-snippet')).color };
    });
    const inactive = await inspect(); assert.ok(inactive.children.every(color => color === inactive.foreground), `${theme.name} inactive selection must inherit readable foreground`);
    await page.locator('.session.active').focus(); const active = await inspect();
    assert.ok(active.children.every(color => color === active.foreground), `${theme.name} active selection must inherit readable foreground`);
    assert.notEqual(active.foreground, active.muted); assert.equal(active.muted, inactive.muted);
    console.log(theme.name, 'selection metadata/snippet colors follow theme foreground.');
  }
  await page.evaluate(() => {
    const style = document.documentElement.style;
    style.removeProperty('--vscode-list-inactiveSelectionForeground');
    style.setProperty('--vscode-list-inactiveSelectionBackground', '#e4e4ef');
    style.setProperty('--vscode-sideBar-foreground', '#333333');
    style.setProperty('--vscode-foreground', '#222222');
    style.setProperty('--vscode-list-activeSelectionForeground', '#ffffff');
    style.setProperty('--vscode-list-activeSelectionBackground', '#005fb8');
    document.querySelector('.session.active').blur();
  });
  const fallback = await page.locator('.session.active').evaluate(node => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor, snippet: getComputedStyle(node.querySelector('.session-snippet')).color }));
  assert.deepEqual(fallback, { color: 'rgb(51, 51, 51)', background: 'rgb(228, 228, 239)', snippet: 'rgb(51, 51, 51)' });
  console.log('Missing inactive foreground uses normal sidebar text, never active white.');
} finally { await browser?.close(); await new Promise(done => server.close(done)); }
