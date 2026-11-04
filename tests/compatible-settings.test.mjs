import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
const require = createRequire(import.meta.url);
const { parseSettingsRequest } = require('../vscode/out/settingsProtocol.js');
const state = {};
vm.runInNewContext(await readFile(new URL('../vscode/media/settings-state.js', import.meta.url), 'utf8'), state);
const model = { id: 'custom-model', contextWindow: 128000, maxTokens: 8192, reasoning: true, input: ['text', 'image'] };
const request = operation => parseSettingsRequest({ type: 'settingsRequest', requestId: 1, operation });
const draft = { kind: 'createProvider', family: 'openai-compatible', displayName: 'Custom', enabled: true, baseURL: 'https://example.com/v1', protocol: 'openai-responses', modelOverrides: [model] };
test('compatible protocol and manual model configuration cross the bounded request contract', () => {
  assert.deepEqual(request(draft).operation, draft);
  assert.equal(state.dshCompanionSettingsState.modelOverridesValid([model]), true);
  assert.equal(request({ ...draft, modelOverrides: [] }).operation.modelOverrides.length, 0);
});
test('malformed compatible fields and generic config objects never enter settings operations', () => {
  for (const patch of [{ protocol: 'other' }, { config: { secret: 'never' } }, { modelOverrides: Array(101).fill(model) },
    { modelOverrides: [model, model] }, { modelOverrides: [{ ...model, extra: true }] },
    { modelOverrides: [{ ...model, maxTokens: 128001 }] }, { modelOverrides: [{ ...model, input: ['text', 'text'] }] },
    { modelOverrides: [{ id: 'no-token-limits' }] }, { modelOverrides: [{ ...model, contextWindow: 1.5 }] }]) {
    assert.equal(request({ ...draft, ...patch }), undefined);
    if (patch.modelOverrides) assert.equal(state.dshCompanionSettingsState.modelOverridesValid(patch.modelOverrides), false);
  }
});

test('endpoint profiles accept supported protocols only', () => {
  for (const [family, protocol] of [['openai-compatible', 'openai-responses'], ['openai', 'openai-responses'], ['tensorx', 'openai-completions']]) {
    const { modelOverrides, ...profileDraft } = draft;
    const parsed = request({ ...profileDraft, family, protocol });
    assert.equal(parsed.operation.family, family);
    assert.equal(Object.hasOwn(parsed.operation, 'modelOverrides'), false);
    if (family === 'openai-compatible') assert.deepEqual(request({ ...draft, family, protocol, modelOverrides: [] }).operation.modelOverrides, []);
    else for (const modelOverrides of [[], [model]]) assert.equal(request({ ...profileDraft, family, protocol, modelOverrides }), undefined);
  }
  for (const family of ['openrouter', 'unknown']) assert.equal(request({ ...draft, family }), undefined);
  assert.equal(request({ ...draft, family: 'tensorx', protocol: 'openai-responses' }), undefined);
});


test('catalog descriptions are plain read-only text and refresh without replacing model controls', async () => {
  const { fixture, sampleModels, sampleSearch } = await import('./settings-fixture.mjs');
  const ui = fixture({ category: 'models', id: 'route' });
  ui.connected();
  const snapshot = structuredClone(sampleModels);
  snapshot.providers[0].models[0].description = 'Quantization: FP8 <script>alert(1)</script>';
  ui.reply({ models: snapshot, search: structuredClone(sampleSearch) });
  const description = ui.content.querySelector('small');
  const checkbox = description.parent.parent.querySelector('input');
  assert.equal(description.textContent, snapshot.providers[0].models[0].description);
  assert.equal(description.hidden, false);
  assert.equal(description.children.length, 0, 'catalog text must not be parsed as HTML');
  ui.button('Enable all').click();
  snapshot.providers[0].models[0].description = 'Quantization: BF16';
  ui.reply({ models: snapshot, search: structuredClone(sampleSearch) });
  assert.equal(ui.content.querySelector('small'), description);
  assert.equal(description.parent.parent.querySelector('input'), checkbox);
  assert.equal(description.textContent, 'Quantization: BF16');
  ui.button('Enable all').click();
  delete snapshot.providers[0].models[0].description;
  ui.reply({ models: snapshot, search: structuredClone(sampleSearch) });
  assert.equal(description.hidden, true);
  assert.equal(description.textContent, '');
  assert.equal(description.parent.parent.querySelector('input'), checkbox);
});

test('profile editors expose manual metadata only for Custom and omit it on named-profile saves', async () => {
  const { fixture, sampleModels, sampleSearch } = await import('./settings-fixture.mjs');
  for (const familyId of ['openai', 'tensorx', 'openai-compatible']) {
    const ui = fixture({ category: 'models', id: 'route' });
    ui.connected();
    const snapshot = structuredClone(sampleModels);
    snapshot.families[0] = { ...snapshot.families[0], id: familyId, name: familyId };
    Object.assign(snapshot.providers[0], { familyId, protocol: familyId === 'openai' ? 'openai-responses' : 'openai-completions' });
    ui.reply({ models: snapshot, search: structuredClone(sampleSearch) });
    assert.equal(ui.content.querySelectorAll('textarea').length, familyId === 'openai-compatible' ? 1 : 0);
    assert.equal(ui.content.textContent.includes('Model overrides'), familyId === 'openai-compatible');
    ui.content.querySelector('form').dispatch('submit');
    const operation = ui.posts.filter(post => post.type === 'settingsRequest').at(-1).operation;
    assert.equal(operation.kind, 'saveProvider');
    assert.equal(Object.hasOwn(operation, 'modelOverrides'), familyId === 'openai-compatible');
    if (familyId === 'openai-compatible') assert.deepEqual(operation.modelOverrides, []);
  }
});
