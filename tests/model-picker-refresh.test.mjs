import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const renderer = readFileSync(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
const extension = readFileSync(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
const between = (source, start, end) => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1);
  return source.slice(from, to);
};
const refreshSource = between(extension, '  let settingsRefreshPending = false;', '  settingsRefreshers.add(refreshSettings);');
const guardSource = between(extension,
  "    if (typeof message === 'object' && message !== null && !Array.isArray(message)\n      && Object.keys(message).length === 1 && Reflect.get(message, 'type') === 'refreshModelCatalog')",
  '    if (isReadyMessage(message))');
const flush = () => new Promise(resolve => setImmediate(resolve));

function host(client, ready = Promise.resolve(client)) {
  const messages = [];
  const context = vm.createContext({ ready, disposed: false, panel: {}, post: (_panel, message) => messages.push(message) });
  vm.runInContext(`${refreshSource}\nfunction receive(message) { ${guardSource} }`, context);
  return { context, messages, receive: message => context.receive(message) };
}

test('picker opening requests a canonical refresh without clearing the existing catalog', () => {
  const messages = [];
  const modelSearch = { value: 'old', focus() { this.focused = true; } };
  const modelPicker = { hidden: true };
  let renders = 0;
  const context = vm.createContext({
    closeStatControls() {}, closeContextPanel() {}, closeProviderUsagePanel() {}, closeSessionInfoPanel() {},
    modelSearch, modelPicker, modelTrigger: { setAttribute() {} },
    renderModelPicker() { renders++; }, backendReady: () => true,
    vscode: { postMessage: message => messages.push(message) },
  });
  vm.runInContext(between(renderer, 'function openModelPicker()', 'function closeModelPicker'), context);
  context.openModelPicker();
  assert.equal(modelPicker.hidden, false);
  assert.equal(modelSearch.focused, true);
  assert.equal(renders, 1);
  assert.equal(JSON.stringify(messages), '[{"type":"refreshModelCatalog"}]');
  assert.match(renderer, /if \(modelPicker.hidden\) openModelPicker\(\);/);
});

test('catalog and settings responses preserve the typed filter and focus', () => {
  const modelSearch = { value: 'iq', focused: true };
  const modelPicker = { hidden: false };
  const renders = [];
  const context = vm.createContext({ modelSearch, modelPicker,
    isModelCatalog: () => true, providerSettingsSnapshotError: () => undefined,
    renderModelTrigger() {}, updateInputAvailability() {},
    renderModelPicker() { renders.push(modelSearch.value); },
  });
  const catalogBranch = between(renderer, "  if (message.type === 'modelCatalog')", "  if (message.type === 'modelSelection')");
  const settingsBranch = between(renderer, "  if (message.type === 'providerSettings')", "  if (message.type === 'fullAccessApprovalResult')");
  vm.runInContext(`let modelCatalog, providerSettingsSnapshot; function receive(message) { ${catalogBranch}${settingsBranch} }`, context);
  context.receive({ type: 'modelCatalog', catalog: { groups: [{ id: 'stratalokal', models: [{ id: 'iq3_s', contextWindow: 131072 }] }] } });
  context.receive({ type: 'providerSettings', snapshot: { providers: [] } });
  assert.deepEqual(renders, ['iq', 'iq']);
  assert.equal(modelSearch.value, 'iq');
  assert.equal(modelSearch.focused, true);
});

test('native guard accepts only the exact refresh message and does not mutate sessions', async () => {
  let calls = 0;
  const h = host({ refreshModelCatalog: async () => { calls++; }, providerSettings: async () => ({ providers: [] }) });
  for (const message of [null, [], 'refreshModelCatalog', {}, { type: 'refreshModelCatalog', sessionId: 'other' }, { type: 'refreshModelCatalog', rpc: 'selectModel' }]) h.receive(message);
  await flush();
  assert.equal(calls, 0);
  h.receive({ type: 'refreshModelCatalog' });
  await flush();
  assert.equal(calls, 1);
  assert.equal(h.messages[0].type, 'providerSettings');
  assert.ok(extension.indexOf('  settingsRefreshers.add(refreshSettings);') < extension.indexOf('  const receive = panel.webview.onDidReceiveMessage'));
});

test('picker and same-window settings refreshes share one flight and can retry', async () => {
  let release;
  let calls = 0;
  const h = host({ refreshModelCatalog: () => { calls++; return new Promise(resolve => { release = resolve; }); }, providerSettings: async () => ({ providers: [] }) });
  h.receive({ type: 'refreshModelCatalog' });
  h.receive({ type: 'refreshModelCatalog' });
  vm.runInContext('refreshSettings()', h.context);
  await flush();
  assert.equal(calls, 1);
  release();
  await flush();
  h.receive({ type: 'refreshModelCatalog' });
  await flush();
  assert.equal(calls, 2);
  release();
  await flush();
});

test('failure is generic, retryable, and disposal suppresses refresh work and posts', async () => {
  let calls = 0;
  const h = host({ refreshModelCatalog: async () => { calls++; throw new Error('secret'); } });
  h.receive({ type: 'refreshModelCatalog' });
  await flush();
  assert.equal(JSON.stringify(h.messages), '[{"type":"modelCatalogRefreshFailed"}]');
  h.receive({ type: 'refreshModelCatalog' });
  await flush();
  assert.equal(calls, 2);
  h.context.disposed = true;
  h.receive({ type: 'refreshModelCatalog' });
  await flush();
  assert.equal(calls, 2);
  let resolve;
  const pending = host(undefined, new Promise(done => { resolve = done; }));
  pending.receive({ type: 'refreshModelCatalog' });
  pending.context.disposed = true;
  resolve({ refreshModelCatalog() { assert.fail('disposed'); } });
  await flush();
  assert.equal(pending.messages.length, 0);
});

test('refresh failure updates activity status without changing history or action buttons', () => {
  let renders = 0;
  const context = vm.createContext({ renderActivityStatus() { renders++; } });
  vm.runInContext(`let hostStatus; function receive(message) { ${between(renderer, "  if (message.type === 'modelCatalogRefreshFailed')", "  if (message.type === 'modelSelectionFailed')")} }`, context);
  context.receive({ type: 'modelCatalogRefreshFailed' });
  assert.equal(renders, 1);
  assert.match(vm.runInContext('hostStatus', context), /refresh failed.*reopen/);
});
