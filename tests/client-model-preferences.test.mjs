import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient } from '../vscode/out/dshClient.js';

const ok = value => ({ ok: true, value });
const base = { provider: 'p', model: 'base' };
const fast = { provider: 'p', model: 'opaque/current', reasoningEffort: 'high' };
const normal = { speed: 'normal', context: 'short' };
const saved = { ...base, options: { ...normal, speed: 'fast' }, reasoningEffort: 'high' };
const labeled = id => ({ id, name: id });
const model = {
  ...labeled('base'),
  context: { contextWindow: 8192 }, inputModalities: ['text', 'image'],
  options: [
    { ...labeled('speed'), defaultValue: 'normal', values: ['normal', 'fast'].map(labeled) },
    { ...labeled('context'), defaultValue: 'short', values: ['short', 'long'].map(labeled) },
  ],
  optionSelections: [
    { model: fast.model, values: saved.options, context: { contextWindow: 16384 } },
    { model: base.model, values: normal },
    { model: 'large', values: { ...normal, context: 'long' } },
  ],
  reasoning: { defaultEffort: 'medium', efforts: ['medium', 'high'].map(labeled) },
};
const catalog = { default: base, routableProviders: ['p', 'q'], failures: [],
  groups: ['p', 'q'].map(id => ({ ...labeled(id), models: [model, labeled(fast.model), labeled('plain')] })) };
const observable = value => ({ getSnapshot: () => value, subscribe: () => () => {} });

async function fixture(rows = [], draft = false) {
  const writes = [], catalogs = [], selections = [];
  const preferences = {
    list: () => ok(rows),
    set: preference => { writes.push(['set', preference]); return ok(null); },
    reset: (...args) => { writes.push(['reset', ...args]); return ok(null); },
  };
  const session = { selectModel: selected => ok({ selected }) };
  const binding = { eventSource: observable({}), session: {
    ...observable({ openState: 'open' }), sessionId: 's', projections: { faceOf() {} },
    beginSubmission() {}, prompt() {}, updateQueue() {}, cancel() {}, loadOlder() {}, loadThrough() {},
  } };
  const graph = {
    connection: { state: observable('connected') },
    remote: { session, models: { catalog: () => ok(catalog) }, companionModelPreferences: preferences, commands: { list: () => ok([]) } },
    sessions: { retain: () => ({ binding, ready: Promise.resolve(binding) }), subagentAddress() {},
      list: observable({ phase: 'ready', ids: [], byId: {} }) },
  };
  const sink = { modelCatalog: c => catalogs.push(c), modelSelection: s => selections.push(s),
    status() {}, sessionCreated() {}, sessionSummary() {}, compactAvailable() {}, contextPressure() {} };
  const initial = await DshClient.loadModelCatalog(graph);
  const client = new DshClient(undefined, sink, initial, { graph, disposers: [] });
  client.openCanonical = async () => {};
  if (!draft) await client.attachSession('s');
  return { client, initial, session, preferences, writes, selections, latest: () => catalogs.at(-1)?.groups[0].models[0].preference };
}

test('catalog resolves semantic preferences per base and provider without changing restored selection', async () => {
  const f = await fixture([null, { ...saved, options: { speed: 1 } }, { ...saved, model: 'opaque/old' },
    { ...saved, options: { speed: 'fast', context: 'removed', retired: 'yes' } }]);
  assert.deepEqual(f.initial.groups[0].models[0], { ...model, preference: { model: fast.model, reasoningEffort: 'high' } });
  assert.equal(f.initial.groups[1].models[0].preference, undefined);
  assert.deepEqual(f.initial.default, base);
  f.client.acceptModelSelection({ lastUsed: null, next: fast }, 1);
  f.preferences.list = () => ok([{ ...saved, options: { speed: 'fast', context: 'long' }, reasoningEffort: 'removed' }]);
  await f.client.refreshModelCatalog();
  assert.deepEqual(f.latest(), { model: base.model }); // No route for the combined tuple.
  for (const list of [() => ok([{ ...saved, options: [] }]), () => ok({}), () => { throw Error('offline'); }]) {
    f.preferences.list = list;
    await f.client.refreshModelCatalog();
    assert.equal(f.latest(), undefined);
  }
  assert.deepEqual(f.selections, [fast]);
  assert.deepEqual(f.writes, []);
});

test('only acknowledged selections update the picker and persist semantic values, including explicit default effort', async () => {
  const f = await fixture();
  f.session.selectModel = () => ok({ selected: {} });
  await assert.rejects(f.client.selectModel(fast), /invalid model selection/);
  assert.deepEqual(f.writes, []);
  f.session.selectModel = () => ok({ selected: fast });
  await f.client.selectModel(base);
  assert.deepEqual(f.writes, [['set', saved]]);
  assert.deepEqual(f.latest(), { model: fast.model, reasoningEffort: 'high' });
  f.session.selectModel = selected => ok({ selected });
  await f.client.selectModel({ ...base, reasoningEffort: 'medium' });
  assert.deepEqual(f.writes.at(-1), ['set', { ...base, options: normal, reasoningEffort: 'medium' }]);
  await f.client.selectModel(base);
  assert.deepEqual(f.writes.at(-1), ['reset', 'p', 'base']);
  assert.equal(f.latest(), undefined);
  f.preferences.set = async () => { throw Error('unavailable'); };
  await f.client.selectModel(fast);
  assert.deepEqual(f.latest(), { model: fast.model, reasoningEffort: 'high' });
  assert.deepEqual(f.selections, []);
});

test('a pending draft writes only after the new Session accepts its last explicit choice', async () => {
  const f = await fixture([], true);
  await f.client.selectModel(base);
  await f.client.selectModel(fast);
  assert.deepEqual(f.writes, []);
  await f.client.attachSession('new');
  assert.deepEqual(f.writes, [['set', saved]]);
  assert.deepEqual(f.selections, [base, fast]);
});
