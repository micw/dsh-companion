import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = await readFile(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
const functions = script.slice(script.indexOf('function findCatalogModel('), script.indexOf('function renderSessionInformation('));
const recordStart = script.indexOf('function isRecord(');
const rec = script.slice(recordStart, script.indexOf('\n\n', recordStart));
const model = {
  id: 'base', name: 'Model',
  options: [{ id: 'speed', name: 'Speed', defaultValue: 'normal', values: [{ id: 'normal', name: 'Normal' }, { id: 'fast', name: 'Fast' }] }],
  optionSelections: [{ model: 'base', values: { speed: 'normal' } }, { model: 'fast-route', values: { speed: 'fast' } }],
  reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
};
const group = { id: 'p', name: 'Provider', models: [model, { id: 'fast-route', name: 'Raw variant' }, { ...model, id: 'other', name: 'Other', optionSelections: [{ model: 'other', values: { speed: 'normal' } }, { model: 'other-fast', values: { speed: 'fast' } }] }] };
function element() {
  return {
    children: [], dataset: {}, style: {}, attributes: {}, handlers: {},
    get childElementCount() { return this.children.length; },
    append(...children) { this.children.push(...children); }, replaceChildren() { this.children = []; },
    setAttribute(name, value) { this.attributes[name] = value; }, addEventListener(name, handler) { this.handlers[name] = handler; },
    click() { if (!this.disabled) this.handlers.click(); }, querySelector() {},
    isConnected: true, focus() { this.focused = true; }, offsetHeight: 90, getBoundingClientRect: () => ({ top: 0, bottom: 120, height: 120 }),
  };
}
function fixture(selection, preference) {
  const catalogGroup = { ...group, models: [{ ...model, preference }, ...group.models.slice(1)] };
  const api = {};
  const modelTrigger = element(), modelList = element(), modelPicker = element(), modelOptionsPopup = element(), messages = [];
  vm.runInNewContext(`
    const state = {}, modelSearch = { value: '', focus() {} }, running = false, compacting = false;
    const closeStatControls = () => {}, closeContextPanel = () => {}, closeProviderUsagePanel = () => {}, closeSessionInfoPanel = () => {};
    api.open = openModelPicker;
    let modelSelecting = false, modelOptionsAnchor;
    const backendReady = () => true;
    const providerSettingsSnapshot = undefined;
    const vscode = { postMessage: post };
    ${rec}\n${functions}\nrenderModelTrigger(); renderModelPicker(); api.close = () => closeModelOptions(true);
  `, { api, modelTrigger, modelList, modelPicker, modelOptionsPopup, post: message => messages.push(structuredClone(message)), document: { createElement: element }, window: { innerHeight: 500 },
    modelSelection: { provider: 'p', ...selection }, modelCatalog: { groups: [catalogGroup], failures: [], routableProviders: ['p'] } });
  return { ...api, modelTrigger, modelList, modelOptionsPopup, messages };
}

test('restored route IDs collapse to the base row with only nondefault modifiers', () => {
  for (const reasoningEffort of [undefined, 'medium']) {
    assert.equal(fixture({ model: 'base', reasoningEffort }).modelTrigger.title, 'Provider / Model');
  }
  const restored = fixture({ model: 'fast-route', reasoningEffort: 'high' });
  assert.equal(restored.modelTrigger.title, 'Provider / Model · Fast · High');
  const [, row, ...otherRows] = restored.modelList.children[0].children;
  assert.equal(otherRows.length, 1);
  assert.equal(row.children[1].children.at(-1).textContent, 'Fast · High');
  assert.equal(otherRows[0].children[1].children.length, 1);
  assert.equal(row.children[1].attributes['aria-pressed'], 'true');
});

const row = (fixture, index = 0) => fixture.modelList.children[0].children[index + 1];
const controls = fixture => {
  const [header, body] = fixture.modelOptionsPopup.children;
  return { reset: header.children[1], apply: header.children[2], speed: body.children[0].children[1].children, reasoning: body.children[1].children[1] };
};

test('choosing another model with draft options submits its route and effort together', () => {
  const f = fixture({ model: 'fast-route', reasoningEffort: 'high' });
  row(f, 1).children[2].click();
  const { apply, speed, reasoning } = controls(f);
  assert.equal(speed[0].attributes['aria-pressed'], 'true');
  assert.equal(reasoning.dataset.columns, '3');
  assert.deepEqual(reasoning.children.map(button => button.textContent), ['Medium (default)', 'Medium', 'High', 'Max']);
  assert.equal(reasoning.children[0].attributes['aria-pressed'], 'true');
  const topBefore = f.modelOptionsPopup.style.top;
  speed[1].click();
  reasoning.children[2].click();
  assert.equal(reasoning.children[2].attributes['aria-pressed'], 'true');
  assert.equal(reasoning.children[0].attributes['aria-pressed'], 'false');
  assert.equal(f.modelOptionsPopup.style.top, topBefore);
  assert.equal(f.modelOptionsPopup.hidden, false);
  assert.deepEqual(f.messages, []);
  apply.click();
  assert.deepEqual(f.messages, [{ type: 'selectModel', provider: 'p', model: 'other-fast', reasoningEffort: 'high' }]);
  assert.equal(f.modelOptionsPopup.hidden, true);
});

test('editing current options starts at its canonical values and cancelling discards the draft', () => {
  const f = fixture({ model: 'fast-route', reasoningEffort: 'high' });
  const trigger = row(f).children[2];
  trigger.click();
  assert.equal(controls(f).speed[1].attributes['aria-pressed'], 'true');
  controls(f).speed[0].click();
  f.close();
  assert.equal(trigger.focused, true);
  assert.equal(trigger.attributes['aria-expanded'], 'false');
  assert.deepEqual(f.messages, []);
  trigger.click();
  assert.equal(controls(f).speed[1].attributes['aria-pressed'], 'true');
  controls(f).speed[0].click();
  controls(f).apply.click();
  assert.deepEqual(f.messages, [{ type: 'selectModel', provider: 'p', model: 'base', reasoningEffort: 'high' }]);
});

const remembered = { model: 'fast-route', reasoningEffort: 'high' };

test('opening the picker refreshes the catalog and unselected rows show and submit remembered modifiers', () => {
  const f = fixture({ model: 'other' }, remembered);
  f.open();
  assert.deepEqual(f.messages, [{ type: 'refreshModelCatalog' }]);
  const choose = row(f).children[1];
  assert.equal(choose.attributes['aria-pressed'], 'false');
  assert.equal(choose.children.at(-1).textContent, 'Fast · High');
  choose.click();
  assert.deepEqual(f.messages.at(-1), { type: 'selectModel', provider: 'p', ...remembered });
});

test('the selected row and options always reflect the session instead of a remembered preference', () => {
  const f = fixture({ model: 'base' }, remembered);
  assert.equal(f.modelTrigger.title, 'Provider / Model');
  assert.equal(row(f).children[1].children.length, 1);
  row(f).children[2].click();
  const { speed, reasoning } = controls(f);
  assert.equal(speed[0].attributes['aria-pressed'], 'true');
  assert.equal(reasoning.children[0].attributes['aria-pressed'], 'true');
});

test('reset only changes the draft until applying the default route without explicit effort', () => {
  const f = fixture({ model: 'other' }, remembered);
  for (const cancel of [true, false]) {
    row(f).children[2].click();
    const { reset, speed, reasoning, apply } = controls(f);
    assert.equal(speed[1].attributes['aria-pressed'], 'true');
    assert.equal(reasoning.children[2].attributes['aria-pressed'], 'true');
    assert.equal(reset.textContent, 'Reset to defaults');
    reset.click();
    assert.equal(speed[0].attributes['aria-pressed'], 'true');
    assert.equal(reasoning.children[0].attributes['aria-pressed'], 'true');
    assert.deepEqual(f.messages, []);
    if (cancel) f.close();
    else apply.click();
  }
  assert.deepEqual(f.messages, [{ type: 'selectModel', provider: 'p', model: 'base' }]);
});

test('explicit default effort stays implicit in the label but is submitted, unlike stale preferences', () => {
  for (const preference of [{ model: 'base', reasoningEffort: 'medium' }, { model: 'other-fast' },
    { model: 'fast-route', reasoningEffort: 'unknown' }]) {
    const f = fixture({ model: 'other' }, preference);
    assert.equal(row(f).children[1].children.length, 1);
    row(f).children[1].click();
    const expected = preference.model === 'base' ? preference : { model: 'base' };
    assert.deepEqual(f.messages, [{ type: 'selectModel', provider: 'p', ...expected }]);
  }
});

test('clicking another model row uses its defaults without the options popup', () => {
  const f = fixture({ model: 'fast-route', reasoningEffort: 'high' });
  row(f, 1).children[1].click();
  assert.deepEqual(f.messages, [{ type: 'selectModel', provider: 'p', model: 'other' }]);
});
