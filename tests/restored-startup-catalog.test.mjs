import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { DshClient as ProductionClient, parseModelCatalog, parseSessionListSnapshot } from '../vscode/out/dshClient.js';

const source = await readFile(new URL('../vscode/out/dshClient.js', import.meta.url), 'utf8');
const start = source.indexOf('    static async connectCanonical(');
const end = source.indexOf('    /** Confirms a requested cut', start);
assert.ok(start >= 0 && end > start);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const observable = value => ({ getSnapshot: () => value, subscribe: () => () => {} });
const selected = { provider: 'p', model: 'saved', reasoningEffort: 'high' };
const catalog = (model = 'saved') => ({ default: { provider: 'p', model: 'default' }, routableProviders: ['p'],
  groups: [{ id: 'p', name: 'Provider', models: [{ id: model, name: model, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }], failures: [] });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture({ restored = true, origin, projection = { lastUsed: null, next: selected }, deferBinding = false } = {}) {
  const pending = deferred();
  const bindingReady = deferred();
  const calls = [], events = [];
  const session = Object.assign(observable({ openState: 'open', running: false, hasMore: false }), {
    sessionId: 'saved-session', projections: { faceOf: key => observable(key === 'modelSelection' ? projection : undefined) },
    beginSubmission() { assert.fail('pending catalog must not admit a prompt'); },
    prompt() {}, updateQueue() {}, cancel() {}, loadOlder() {}, loadThrough() {},
  });
  const binding = { session, eventSource: observable({ entries: [{ type: 'event', event: {
    seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'restored history' }] },
  } }], change: { kind: 'replace' }, hasMore: false }) };
  const list = { phase: 'ready', ids: ['saved-session'], byId: { 'saved-session': {
    id: 'saved-session', displayTitle: 'Saved', running: false, blank: false, updatedAt: 1, origin,
  } } };
  let modelRequest = () => pending.promise;
  const graph = {
    connection: { state: observable('connected') },
    sessions: {
      list: observable(list), subagentAddress: () => undefined,
      create() { assert.fail('startup must not create a Session'); },
      retain() { calls.push('retain'); return { ready: deferBinding ? bindingReady.promise : Promise.resolve(binding), binding, release() { calls.push('release'); } }; },
    },
    remote: { $on: () => () => {}, models: { catalog: () => { calls.push('catalog'); return modelRequest(); } },
      commands: { list: async () => ({ ok: true, value: [] }) },
      companionProviderAccounts: { list: async () => ({ ok: true, value: [] }) } },
    dispose: async () => { calls.push('dispose'); },
  };
  const context = vm.createContext({
    ProductionClient, node_url_1: { pathToFileURL: value => ({ href: value }) },
    runtime_1: { mountCompanionProviderRemotes: async () => async () => {} },
    importExternalModule: async () => ({ DshWebClient: { connect() {} } }),
    isRecord: value => value !== null && typeof value === 'object',
    assembleCanonicalClient: async () => graph, isCanonicalClientGraph: value => value === graph,
    callCanonicalRemote: async (_graph, namespace, method) => namespace === 'models'
      ? graph.remote.models[method]() : { ok: true, value: {} },
    parseModelCatalog, parsePermissionCatalog: () => ({ options: [], currentValue: 'default' }),
    unwrapCanonicalResult: value => { if (!value.ok) throw Error('remote failed'); return value.value; },
    parseSessionListSnapshot, console,
  });
  // Keep the real constructor, Session retain/open, projections, RPC, refresh and disposal methods.
  const Client = vm.runInContext(`class DshClient extends ProductionClient { ${source.slice(start, end)} }; DshClient`, context);
  const sink = new Proxy({}, { get: (_, key) => (...args) => events.push([key, ...args]) });
  const connecting = Client.connectCanonical('cookie', undefined, sink, restored ? 'saved-session' : undefined,
    'client-module', 'origin', undefined);
  return { pending, calls, events, connecting, graph, openBinding: () => bindingReady.resolve(binding), nextRequest: fn => { modelRequest = fn; } };
}

test('restored history and exact projection are ready before full catalog; pending model actions fail closed', async () => {
  const f = await fixture();
  const client = await f.connecting;
  assert.ok(f.calls.includes('retain'));
  assert.ok(f.events.some(([kind, role, text]) => kind === 'history' && role === 'user' && text === 'restored history'));
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  assert.equal(f.events.some(([kind]) => kind === 'modelCatalog'), false);
  await assert.rejects(client.prompt('not sent', 'request'), /Models are still loading/);
  await assert.rejects(client.selectModel(selected), /Models are still loading/);
  f.pending.resolve({ ok: true, value: catalog() });
  await tick();
  assert.equal(f.events.filter(([kind]) => kind === 'modelCatalog').length, 1);
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  client.dispose();
});

test('explicit restore keeps rewind and subagent identities but rejects side chats before retention', async () => {
  for (const origin of ['rewind', 'subagent']) {
    const f = await fixture({ origin });
    const client = await f.connecting;
    assert.deepEqual(f.events.find(([kind]) => kind === 'sessionCreated'), ['sessionCreated', 'saved-session']);
    assert.ok(f.events.some(([kind, role]) => kind === 'history' && role === 'user'));
    client.dispose();
  }
  for (const origin of ['side', 'unknown']) {
    const f = await fixture({ origin });
    await assert.rejects(f.connecting, /is not available/);
    assert.equal(f.calls.includes('retain'), false);
  }
});

test('catalog arriving before retained projection never publishes an optimistic deployment default', async () => {
  const f = await fixture({ deferBinding: true });
  f.pending.resolve({ ok: true, value: catalog() });
  await tick();
  assert.equal(f.events.some(([kind]) => kind === 'modelSelection'), false);
  f.openBinding();
  const client = await f.connecting;
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  client.dispose();
});

test('last-used route is restored without a deployment default or pending next route', async () => {
  const f = await fixture({ projection: { lastUsed: selected, next: null } });
  const client = await f.connecting;
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  f.pending.resolve({ ok: true, value: catalog() });
  await tick();
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  client.dispose();
});

test('empty projection stays unknown until authoritative catalog default arrives', async () => {
  const f = await fixture({ projection: { lastUsed: null, next: null } });
  const client = await f.connecting;
  assert.equal(f.events.some(([kind]) => kind === 'modelSelection'), false);
  f.pending.resolve({ ok: true, value: catalog() });
  await tick();
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [catalog().default]);
  client.dispose();
});

for (const reject of [false, true]) test(`late initial catalog ${reject ? 'failure' : 'success'} cannot overwrite explicit refresh`, async () => {
  const f = await fixture();
  const client = await f.connecting;
  f.nextRequest(async () => ({ ok: true, value: catalog('new-model') }));
  await client.refreshModelCatalog();
  const before = f.events.length;
  if (reject) f.pending.reject(Error('initial catalog unavailable'));
  else f.pending.resolve({ ok: true, value: catalog('old-model') });
  await tick();
  assert.equal(f.events.length, before);
  assert.equal(f.events.filter(([kind]) => kind === 'modelCatalog').at(-1)[1].groups[0].models[0].id, 'new-model');
  client.dispose();
});

for (const reject of [false, true]) test(`disposed restored client ignores late catalog ${reject ? 'failure' : 'success'}`, async () => {
  const f = await fixture();
  const client = await f.connecting;
  client.dispose();
  const before = f.events.length;
  if (reject) f.pending.reject(Error('catalog unavailable'));
  else f.pending.resolve({ ok: true, value: catalog() });
  await tick();
  assert.equal(f.events.length, before);
});

test('catalog rejection leaves restored history readable and retry does not replace durable selection', async () => {
  const f = await fixture();
  const client = await f.connecting;
  f.pending.reject(Error('catalog unavailable'));
  await tick();
  assert.ok(f.events.some(([kind, text]) => kind === 'status' && text.includes('Model catalog unavailable')));
  await assert.rejects(client.prompt('not sent', 'request'), /Models are still loading/);
  f.nextRequest(async () => ({ ok: true, value: catalog() }));
  await client.refreshModelCatalog();
  assert.deepEqual(f.events.filter(([kind]) => kind === 'modelSelection').map(([, value]) => value), [selected]);
  client.dispose();
});

test('fresh draft still waits for catalog and never retains or creates a Session', async () => {
  const f = await fixture({ restored: false });
  let returned = false;
  void f.connecting.then(() => { returned = true; });
  await tick();
  assert.equal(returned, false);
  assert.equal(f.calls.includes('retain'), false);
  f.pending.resolve({ ok: true, value: catalog() });
  const client = await f.connecting;
  assert.equal(f.calls.includes('retain'), false);
  client.dispose();
});
