import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { DshClient, DshSessionBrowser, parseSessionListSnapshot } from '../vscode/out/dshClient.js';

function observable(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of listeners) fn(); },
  };
}
const row = (id, parentId, running = false) => ({ id, displayTitle: `Title ${id}`, running, updatedAt: 1, blank: false,
  ...(parentId ? { parentId, origin: 'subagent' } : {}) });
const snapshot = (...rows) => ({ phase: 'ready', ids: rows.map(r => r.id), byId: Object.fromEntries(rows.map(r => [r.id, r])) });
const job = (id, overrides) => ({ id, owner: 'root', kind: 'bash', label: 'sleep 2', startedAt: 42, status: 'running', ...overrides });
const event = (type, data) => ({ type: 'event', event: { type, data, time: 12, seq: 1 } });
const replace = (...entries) => ({ entries, hasMore: false, change: { kind: 'replace' } });
const append = (...entries) => ({ entries, hasMore: false, change: { kind: 'append', entries } });

// Model the SDK supervisor separately from its generated direct namespace methods.
function streams() {
  const opened = [];
  function open(name, request, signal) {
    let next;
    const source = {
      name, request, signal,
      async send(value) { assert.ok(next); next({ value, done: false }); await tick(); },
      [Symbol.asyncIterator]() { return this; },
      next() { return new Promise(resolve => { next = resolve; }); },
    };
    signal.addEventListener('abort', () => next?.({ done: true }), { once: true });
    opened.push(source);
    return source;
  }
  const remote = {
    job: { list: (request, signal) => open('list', request, signal), follow: (request, signal) => open('follow', request, signal) },
    companionSessionDiscovery: { activeJobs: signal => open('owners', undefined, signal) },
    $stream(options) {
      let controller;
      let disposed = false;
      return {
        async *[Symbol.asyncIterator]() {
          while (!disposed) {
            controller = new AbortController();
            const source = options.open(controller.signal);
            source.interrupt = async () => { options.carrierFailed(); controller.abort(); await tick(); };
            for await (const value of source) yield { value, accept() {} };
          }
        },
        async dispose() { disposed = true; controller.abort(); },
      };
    },
  };
  return { opened, remote };
}

async function chat(t, { entries = [], list = snapshot(row('root')), preview, sdk = streams() } = {}) {
  const session = Object.assign(observable({ openState: 'open', hasMore: false, running: false }), {
    sessionId: 'root', projections: { faceOf: () => observable(undefined) },
  });
  const events = observable(replace(...entries));
  const state = observable('connected');
  const sessions = { list: observable(list) };
  const graph = { sessions, connection: { state }, remote: sdk.remote, async dispose() {} };
  const canonical = { graph, binding: { session, eventSource: events }, requestAliases: new Map(), disposers: [], async disposeProviderRemotes() {} };
  const history = [], running = [];
  const sink = new Proxy({ backgroundActivity: items => history.push(items), reset: () => history.push('reset'), running: value => running.push(value) },
    { get: (obj, key) => obj[key] ?? (() => {}) });
  const client = new DshClient(undefined, sink, undefined, canonical, undefined, preview);
  client.sessionIdValue = session.sessionId;
  t.after(() => client.dispose());
  await client.openCanonical();
  return { history, running, events, client, list: sessions.list, state, opened: sdk.opened, ids: () => history.at(-1).map(item => item.id) };
}

test('rewinds own independent activity; side chats and their descendants stay out of root sessions', async t => {
  const rewind = { ...row('root', 'source'), origin: 'rewind', completed: true };
  const side = { ...row('side', 'root', true), origin: 'side' };
  const list = snapshot(row('source'), side, row('side-agent', 'side', true), rewind);
  const f = await chat(t, { list, sdk: { remote: {} } });
  assert.deepEqual(f.ids(), []);
  const project = state => parseSessionListSnapshot(state, new Set(['side', 'side-agent'])).sessions
    .map(r => [r.sessionId, r.completed, r.backgroundRunning]);
  assert.deepEqual(project(list), [['source', false, undefined], ['root', true, undefined]]);
  const active = snapshot(...Object.values(list.byId), row('own-agent', 'root', true));
  f.list.set(active);
  assert.deepEqual(f.ids(), ['own-agent']);
  assert.deepEqual(project(active), [['source', false, undefined], ['root', true, true]]);
  assert.throws(() => project(snapshot({ ...rewind, origin: 'future' })), /invalid Session list entry/);
});

test('idle roots project only running descendants through idle intermediates, including byId-only children', async t => {
  const list = snapshot(row('root'), row('child', 'root'), row('other'), row('unrelated', 'other', true),
    { ...row('fork'), parentId: 'root' }, row('forked', 'fork', true), row('orphan', 'missing', true),
    row('a', 'b', true), row('b', 'a', true));
  list.byId.nested = row('nested', 'child', true);
  const f = await chat(t, { list, sdk: { remote: {} } });
  assert.deepEqual(f.history, ['reset', [{ id: 'nested', kind: 'agent', label: 'Title nested', status: 'running' }]]);
  assert.deepEqual(parseSessionListSnapshot(list).sessions.map(r => [r.sessionId, r.running, r.backgroundRunning]),
    [['root', false, true], ['other', false, true], ['fork', false, true]]);
  f.list.set(snapshot(row('root'), row('child', 'root', true)));
  assert.deepEqual(f.ids(), ['child']);
  f.events.set(replace());
  assert.equal(f.history.at(-2), 'reset');
  assert.deepEqual(f.ids(), ['child']);
  f.list.set(snapshot(row('root'), row('child', 'root'), { ...row('fork'), parentId: 'root' }, row('forked', 'fork', true)));
  assert.deepEqual(f.ids(), []);
  assert.equal(parseSessionListSnapshot(f.list.getSnapshot()).sessions[0].backgroundRunning, undefined);
  assert.deepEqual(f.running, [false]);
});

test('owned live roster replaces atomically across calls, timeout promotion, history reset and reconnect', async t => {
  const call = event('tool/call', { turn: 1, name: 'bash', callId: 'c', arguments: JSON.stringify({ command: 'sleep 2' }) });
  const f = await chat(t, { entries: [call], list: snapshot(row('root'), row('child', 'root', true)) });
  const [roster] = f.opened;
  assert.deepEqual(roster.request, { sessionId: 'root' });
  await roster.send({ type: 'rows', jobs: [job('fg'), job('foreign', { owner: 'other' }), job('shared', { owner: undefined }),
    job('childJob', { owner: 'child' }), job('done', { status: 'completed' }), job('bad', { startedAt: -1 }),
    job('workflow', { label: 'Checking', progress: '1/3', kind: 'workflow', status: 'stopping' })] });
  assert.deepEqual(f.ids(), ['child', 'workflow']);
  assert.deepEqual(f.history.at(-1)[1], { id: 'workflow', kind: 'job', label: 'Checking', detail: '1/3', startedAt: 42, status: 'stopping', canFollow: true });
  f.events.set(append(event('tool/result', { message: { source: { callId: 'c' }, content: [] } })));
  assert.deepEqual(f.ids(), ['child', 'fg', 'workflow']);
  assert.equal(f.history.at(-1)[1].kind, 'command');
  f.events.set(replace(call));
  assert.deepEqual(f.ids(), ['child', 'workflow']);
  f.events.set(replace(event('tool/call', { turn: 1, name: 'bash', callId: 'bg', arguments: { command: 'sleep 2', run_in_background: true } })));
  assert.deepEqual(f.ids(), ['child', 'fg', 'workflow']);
  f.state.set('disconnected');
  assert.deepEqual(f.ids(), []);
  await roster.interrupt();
  f.state.set('connected');
  assert.deepEqual(f.ids(), ['child']);
  await f.opened.at(-1).send({ type: 'rows', jobs: [job('new')] });
  assert.deepEqual(f.ids(), ['child', 'new']);
  await f.opened.at(-1).send({ type: 'rows', jobs: [] });
  assert.deepEqual(f.ids(), ['child']);
  f.client.dispose();
  assert.ok(f.opened.at(-1).signal.aborted);
  assert.deepEqual(f.ids(), []);
  assert.deepEqual(f.running, [false]);
});

test('following requires an owned live id and matching anchor, resumes by byte cursor, bounds cumulative text and releases streams', async t => {
  const f = await chat(t);
  const log = [];
  const own = job('active');
  await f.opened[0].send({ type: 'rows', jobs: [own, job('unowned', { owner: undefined })] });
  for (const id of ['unowned', 'unknown']) f.client.watchJobOutput(id, text => log.push(text))();
  assert.deepEqual(f.opened.map(s => s.name), ['list', 'owners']);
  const follow = () => f.client.watchJobOutput('active', text => log.push(text));
  const denied = follow();
  await f.opened.at(-1).send({ type: 'opened', job: { ...own, owner: undefined }, from: 0 });
  assert.ok(f.opened.at(-1).signal.aborted);
  denied();
  const release = follow();
  const first = f.opened.at(-1);
  assert.deepEqual(first.request, { sessionId: 'root', jobId: 'active' });
  await first.send({ type: 'opened', job: own, from: 0 });
  let at = 0;
  async function chunk(text) {
    const next = at + Buffer.byteLength(text);
    await f.opened.at(-1).send({ type: 'output', chunks: [{ text, at }], next });
    at = next;
  }
  await chunk('\x1b[34m中文\x1b[0m\n');
  await first.interrupt();
  assert.deepEqual(f.opened.at(-1).request, { sessionId: 'root', jobId: 'active', from: at });
  await f.opened.at(-1).send({ type: 'opened', job: own, from: at });
  await chunk('next');
  assert.deepEqual(log, ['中文\n', '中文\nnext']);
  await chunk('🐾'.repeat(20_000) + '!');
  assert.ok(log.at(-1).length <= 32_768 && log.at(-1).endsWith('🐾!') && log.at(-1).isWellFormed());
  release(); release();
  assert.ok(f.opened.at(-1).signal.aborted);
  follow();
  f.client.dispose();
  assert.ok(f.opened.every(source => source.signal.aborted));
});

test('browser watches one owner set, rolls up idle descendants, clears stale frames and tears down on disposal', async () => {
  const { remote, opened } = streams();
  const list = observable(snapshot(row('root'), row('idle', 'root'), row('other')));
  let changes = 0;
  const browser = new DshSessionBrowser({ remote, sessions: { list }, async dispose() {} }, () => changes++, async () => {});
  const active = () => browser.snapshot().sessions.filter(s => s.backgroundRunning).map(s => s.sessionId);
  assert.deepEqual(opened.map(source => source.name), ['owners']);
  await opened[0].send([{ sessionId: 'idle', count: 1 }, { sessionId: 'other', count: 2 }]);
  assert.deepEqual(active(), ['root', 'other']);
  assert.equal(changes, 1);
  await opened[0].send([]);
  assert.deepEqual(active(), []);
  await opened[0].send([{ sessionId: 'root', count: 1 }]);
  await opened[0].interrupt();
  assert.deepEqual(active(), []);
  await opened[1].send([{ sessionId: 'other', count: 1 }]);
  assert.deepEqual(active(), ['other']);
  await opened[1].send([{ sessionId: 'root', count: 1 }, { sessionId: 'other', count: -1 }]);
  assert.deepEqual(active(), []);
  await browser.dispose();
  assert.ok(opened.every(source => source.signal.aborted));
  const before = changes;
  list.set(snapshot(row('other')));
  assert.equal(changes, before);
});

test('restore waits for baselines and keeps an idle descendant job visible without exposing its payload', async t => {
  const list = snapshot(row('root'), row('child', 'root'), row('nested', 'child'), row('other'));
  const f = await chat(t, { list });
  const [roster, owners] = f.opened;
  await roster.send({ type: 'rows', jobs: [job('foreign', { owner: 'nested', label: 'private' })] });
  assert.deepEqual(f.history, ['reset']);
  await owners.send([{ sessionId: 'nested', count: 2 }]);
  assert.deepEqual(f.history.at(-1), [{ id: 'descendant:nested', kind: 'job', label: 'Background work: Title nested', status: 'running' }]);
  const before = f.history.length;
  await owners.send([{ sessionId: 'nested', count: 2 }, { sessionId: 'other', count: 1 }]);
  assert.equal(f.history.length, before);
  f.list.set(snapshot(row('root'), row('child', 'root'), row('nested', 'child', true)));
  assert.deepEqual(f.ids(), ['nested']);
  f.list.set(list);
  assert.deepEqual(f.ids(), ['descendant:nested']);
  f.client.watchJobOutput('descendant:nested', () => assert.fail('not followable'))();
  assert.equal(f.opened.length, 2);
  await owners.send([]);
  assert.deepEqual(f.ids(), []);
});

test('missing or unavailable optional streams do not block empty activity after reset', async t => {
  for (const remote of [{}, { ...streams().remote, $stream() { throw Error('unsupported'); } },
    { ...streams().remote, $stream: () => ({ async *[Symbol.asyncIterator]() { throw Error('unavailable'); }, async dispose() {} }) }]) {
    const f = await chat(t, { sdk: { remote } });
    await tick();
    assert.deepEqual(f.history, ['reset', []]);
  }
});

test('a fork preview never starts a live background subscription', async t => {
  const f = await chat(t, { preview: 1, list: snapshot(row('root'), row('child', 'root', true)) });
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.history, ['reset']);
});
