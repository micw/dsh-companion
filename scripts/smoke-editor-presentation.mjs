#!/usr/bin/env node
/** Compare the actual pre-migration editor renderer with the common renderer on the same fixture. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import vm from 'node:vm';
import ts from '../vscode/node_modules/typescript/lib/typescript.js';
const { values } = parseArgs({ options: { playwright: { type: 'string' }, browser: { type: 'string' }, output: { type: 'string', default: '/tmp/dsh-editor-presentation' } }, strict: true });
if (!values.playwright || !values.browser) throw new Error('Provide browser and Playwright module paths');
const { chromium } = await import(pathToFileURL(resolve(values.playwright)).href);
const reference = path => execFileSync('git', ['show', `c9144ec:${path}`], { encoding: 'utf8' });
const sources = { legacy: reference('vscode/src/extension.ts'), shared: await readFile('vscode/src/extension.ts', 'utf8') };
const html = {};
for (const name of ['legacy', 'shared']) {
  const sandbox = { randomBytes };
  vm.runInNewContext(ts.transpileModule(sources[name].slice(sources[name].indexOf('function editorHtml(')) + '\nglobalThis.render=editorHtml;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, sandbox);
  html[name] = sandbox.render({ cspSource: "'self'", asWebviewUri: uri => ({ toString: () => `/${name}/${uri}` }) }, 'transcript-state.js', 'scroll-diagnostics.js', 'mermaid-bundle.js', 'main.js', 'style.css', 'chat-ui.js', 'chat-ui.css');
}
const allowed = new Set(['main.js', 'style.css', 'transcript-state.js', 'scroll-diagnostics.js', 'mermaid-bundle.js', 'chat-ui.js', 'chat-ui.css']);
const themeCss = 'body { --vscode-font-family: system-ui, sans-serif; --vscode-font-size: 13px; --vscode-editor-font-family: monospace; --vscode-editor-font-size: 13px; --vscode-foreground: #555; --vscode-descriptionForeground: #777; --vscode-editor-background: #fff; --vscode-panel-border: #d2d2d2; --vscode-widget-border: #d2d2d2; --vscode-focusBorder: #0098ff; --vscode-icon-foreground: #555; --vscode-textBlockQuote-background: #f0f0f0; --vscode-textPreformat-foreground: #b80000; --vscode-textCodeBlock-background: #f0f0f0; --vscode-editorWidget-background: #fff; --vscode-button-background: #007acc; --vscode-button-foreground: #fff; --vscode-errorForeground: #d02000; }';
const server = createServer((req, res) => { void (async () => {
  if (req.url === '/theme.css') { res.setHeader('Content-Type', 'text/css'); res.end(themeCss); return; }
  const [, variant, file] = new URL(req.url, 'http://localhost').pathname.split('/');
  if (!html[variant]) { res.writeHead(404).end(); return; }
  if (!file) { res.setHeader('Content-Type', 'text/html'); res.end(html[variant]); return; }
  if (!allowed.has(file)) { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(variant === 'legacy' && ['main.js', 'style.css', 'transcript-state.js'].includes(file) ? reference(`vscode/media/${file}`) : await readFile(`vscode/media/${file}`));
})().catch(() => res.writeHead(500).end()); });
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
await mkdir(values.output, { recursive: true });
let browser;
try {
  browser = await chromium.launch({ executablePath: resolve(values.browser), headless: true, args: ['--no-sandbox'] });
  const observations = {};
  for (const variant of ['legacy', 'shared']) {
    const page = await browser.newPage({ viewport: { width: 1270, height: 780 } }); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { window.__posts = []; window.acquireVsCodeApi = () => ({ getState: () => ({}), setState: () => {}, postMessage: m => window.__posts.push(m) }); });
    await page.goto(`${base}/${variant}/`);
    await page.addStyleTag({ url: base + '/theme.css' });
    await page.waitForFunction(() => window.__posts.some(m => m.type === 'ready'));
    const send = message => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message })), message);
    const process = event => send({ type: 'process', event });
    await process({ type: 'turn-start', turn: 1, time: 1000 });
    await send({ type: 'message', role: 'user', text: 'stop', time: 1000, turn: 1, step: 1 });
    await process({ type: 'context', turn: 1, id: 'context', label: 'Background job', summary: 'bash fixture: inspect session metadata', detail: 'Canonical tool output' });
    await process({ type: 'status', turn: 1, id: 'tokens', kind: 'reasoning-token-progress', step: 1, basis: 'reported', totalTokens: 39 });
    await send({ type: 'message', role: 'assistant', text: 'Stopped. No further queries will run.', html: '<p>Stopped. No further queries will run.</p>', time: 2000, turn: 1, step: 1 });
    await process({ type: 'turn-summary', turn: 1, summary: { completedAt: 20000, runMs: 19000, reason: 'cancelled', usage: { uncachedInputTokens: 519900, outputTokens: 100, totalTokens: 520000 } } });
    await process({ type: 'turn-end', turn: 1, time: 20000, reason: 'cancelled', seq: 30, replay: false });
    await page.locator('.turn-process').first().evaluate(node => { node.open = true; });
    observations[variant] = await page.evaluate(() => {
      const root = document.getElementById('output'), summary = root.querySelector('.turn-process > summary');
      const footer = root.querySelector('.turn-footer');
      const actions = root.querySelector('.message-copy-actions');
      const style = node => { const s = getComputedStyle(node); return { background: s.backgroundColor, border: s.borderTopWidth, radius: s.borderRadius }; };
      return {
        process: summary.textContent.trim(), rows: [...root.querySelectorAll('.row-title')].map(node => node.textContent),
        previews: [...root.querySelectorAll('.row-summary')].map(node => node.textContent),
        copy: actions ? [...actions.querySelectorAll('button')].map(node => node.textContent) : [],
        userCopy: root.querySelectorAll('.message.user button').length,
        stats: footer ? [...footer.querySelectorAll('.stat-trigger')].map(node => node.textContent.trim()) : [],
        statIcons: footer?.querySelectorAll('.stat-icon').length ?? 0,
        footerFork: footer?.querySelector('.turn-fork')?.textContent,
        processFork: root.querySelectorAll('.turn-process .turn-fork').length,
        processStyle: style(root.querySelector('.turn-process')), statStyle: style(root.querySelector('.stat-trigger')),
        copyRight: actions ? getComputedStyle(actions).justifyContent : undefined,
      };
    });
    assert.deepEqual(errors, [], `${variant} editor fixture errors`);
    await page.locator('#output').screenshot({ path: `${values.output}/${variant}.png` });
    await page.close();
  }
  assert.deepEqual(observations.shared, observations.legacy, 'common renderer must preserve the original editor presentation');
  console.log('Original/shared actual editor presentation matches:', JSON.stringify(observations.shared));
} finally { await browser?.close(); await new Promise(done => server.close(done)); }
