import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { DshClient } from '../vscode/out/dshClient.js';

function observable(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of listeners) fn(); },
    listeners,
  };
}

const ref = { id: 'one', revision: 3 };
const goal = { ...ref, phase: 'active', objective: 'Work', maxGoalRounds: 4 };
const initial = { goal, roundsStarted: 2, createdAt: 1, updatedAt: 2 };
const view = { ...goal, roundsStarted: 2, activation: 'disarmed' };
const ok = value => ({ ok: true, value });
const window = { entries: [], change: { kind: 'replace' }, hasMore: false };

async function chat(t, { value = initial, preview, child, unsupported, mutate } = {}) {
  const events = observable(window);
  const projection = observable(value);
  const state = observable('connected');
  const session = Object.assign(observable({ openState: 'open', hasMore: false, running: false }), {
    sessionId: 'root', projections: { faceOf: key => key === 'goal' ? unsupported ? undefined : projection : observable() },
  });
  const reads = [], writes = [], history = [];
  let listener;
  const remote = unsupported ? {} : {
    $on(name, fn) {
      assert.equal(name, 'goal/activation-changed');
      listener = fn;
      return () => { listener = undefined; };
    },
    goals: {
      get(sessionId) {
        assert.equal(sessionId, 'root');
        const read = Promise.withResolvers();
        reads.push(read);
        return read.promise;
      },
      ...Object.fromEntries(['pause', 'resume', 'clear', 'edit'].map(action => [action, (...args) => {
        writes.push([action, ...args]);
        return mutate?.(action, ...args);
      }])),
    },
  };
  const graph = { sessions: { subagentAddress: () => child }, connection: { state }, remote, async dispose() {} };
  const canonical = { graph, binding: { session, eventSource: events }, requestAliases: new Map(), disposers: [], async disposeProviderRemotes() {} };
  const sink = new Proxy({ backgroundActivity: false, goalActivity: value => history.push(value), reset: () => history.push('reset') },
    { get: (obj, key) => obj[key] ?? (() => {}) });
  const client = new DshClient(undefined, sink, undefined, canonical, undefined, preview);
  client.sessionIdValue = session.sessionId;
  t.after(() => client.dispose());
  await client.openCanonical();
  return { client, session, projection, events, state, reads, writes, history, latest: () => history.at(-1),
    emit: (goal, sessionId = 'root') => listener?.({ goal, sessionId }), subscribed: () => !!listener };
}

test('restore, admitted rounds, replacement and clear use only canonical goal projections', async t => {
  const f = await chat(t);
  assert.deepEqual(f.history, ['reset', { ...view, activation: 'unknown' }]);
  f.reads[0].resolve(ok({ ...view, objective: 'Not authoritative', roundsStarted: 99 }));
  await tick();
  assert.deepEqual(f.latest(), view);
  f.projection.set({ ...initial, roundsStarted: 3 });
  assert.deepEqual(f.latest(), { ...view, roundsStarted: 3 });
  f.events.set(window);
  assert.deepEqual(f.history.slice(-2), ['reset', { ...view, roundsStarted: 3 }]);
  const blocked = { ...goal, phase: 'blocked', revision: 4, blockedReason: { code: 'waiting', message: 'Needs review' } };
  f.projection.set({ goal: blocked, roundsStarted: 3 });
  f.projection.set(initial);
  assert.deepEqual(f.latest(), { ...blocked, roundsStarted: 3, activation: 'unknown' });
  f.projection.set({ goal: { ...goal, revision: 5, phase: 'complete' }, roundsStarted: 3 });
  assert.equal(f.latest().phase, 'complete');
  f.projection.set(null);
  f.reads.at(-1).resolve(ok(view));
  await tick();
  assert.equal(f.latest(), null);
  f.projection.set({ goal: { ...goal, id: 'new', revision: 1 }, roundsStarted: 0 });
  assert.equal(f.latest().id, 'new');
  assert.equal(f.latest().activation, 'unknown');
  assert.deepEqual(f.writes, []);
});

test('only matching activation edges or fresh reads cross a running or connection transition', async t => {
  const f = await chat(t);
  const armed = { ...ref, activation: 'armed' };
  f.emit(armed, 'another');
  f.emit({ ...armed, revision: 2 });
  f.emit({ ...ref, activation: true });
  assert.equal(f.latest().activation, 'unknown');
  f.emit(armed);
  f.reads[0].resolve(ok(view));
  await tick();
  assert.equal(f.latest().activation, 'armed');
  f.session.set({ ...f.session.getSnapshot(), running: true });
  f.state.set('disconnected');
  f.emit(armed);
  f.state.set('connecting');
  f.state.set('connected');
  assert.equal(f.reads.length, 3);
  f.reads[1].resolve(ok({ ...view, activation: 'armed' }));
  await tick();
  assert.equal(f.latest().activation, 'unknown');
  f.reads[2].resolve(ok(view));
  await tick();
  assert.deepEqual(f.latest(), view);
  f.emit({ ...armed, revision: 4 });
  f.projection.set({ ...initial, goal: { ...goal, revision: 4 } });
  assert.equal(f.latest().activation, 'armed');
  f.emit(undefined);
  assert.equal(f.latest().activation, 'unknown');
  assert.deepEqual(f.writes, []);
  f.client.dispose();
  assert.equal(f.subscribed(), false);
  assert.equal(f.projection.listeners.size, 0);
  f.reads.at(-1).resolve(ok({ ...view, revision: 4 }));
  await tick();
  assert.equal(f.latest().activation, 'unknown');
});

test('unsupported, empty, malformed and non-root scopes do not expose a mutable goal', async t => {
  for (const options of [{ unsupported: true }, { value: null }, { value: { ...initial, roundsStarted: -1 } },
    { value: { ...initial, goal: { ...goal, revision: 0 } } }, { preview: 7 }, { child: {} }]) {
    const f = await chat(t, options);
    assert.deepEqual(f.history, ['reset', null]);
    await assert.rejects(f.client.updateGoal({ ...ref, action: 'clear' }));
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.reads, []);
  }
});

test('goal controls send exact CAS arguments once and wait for the projection to change', async t => {
  const next = { id: ref.id, revision: 4 };
  const f = await chat(t, { mutate: action => ok({
    clear: next, pause: { ...view, ...next, phase: 'paused' }, resume: { ...view, ...next, activation: 'armed' },
    edit: { ...view, ...next, objective: 'New goal' },
  }[action]) });
  for (const action of ['pause', 'resume', 'clear']) await f.client.updateGoal({ ...ref, action });
  await f.client.updateGoal({ ...ref, action: 'edit', objective: ' New goal ' });
  assert.deepEqual(f.writes, [['pause', 'root', ref], ['resume', 'root', ref], ['clear', 'root', ref],
    ['edit', 'root', ref, { objective: 'New goal' }]]);
  assert.deepEqual(f.latest(), { ...view, activation: 'unknown' });
});

test('stale requests, invalid replies, rejection and interrupted writes are never replayed', async t => {
  const pending = Promise.withResolvers();
  const replies = [{ ok: false, error: { code: 'conflict', message: 'Stale goal' } }, ok(undefined),
    ok({ ...ref, revision: 5 }), ok({ id: 'wrong', revision: 4 }), ok({ ...ref, revision: 4 }), pending.promise];
  const f = await chat(t, { mutate: () => replies.shift() });
  const clear = { ...ref, action: 'clear' };
  for (const invalid of [{ revision: 1 }, { id: 'other' }, { action: 'create' }, { action: 'edit', objective: ' ' },
    { action: 'edit', objective: 'x'.repeat(65537) }, { objective: 'extra' }]) {
    await assert.rejects(f.client.updateGoal({ ...clear, ...invalid }));
  }
  assert.equal(f.writes.length, 0);
  await assert.rejects(f.client.updateGoal(clear), /conflict: Stale goal/);
  for (const action of ['clear', 'clear', 'clear', 'pause']) {
    await assert.rejects(f.client.updateGoal({ ...ref, action }), /invalid goal update/);
  }
  const attempt = f.client.updateGoal(clear);
  f.state.set('disconnected');
  await assert.rejects(f.client.updateGoal(clear), /reconnecting/);
  pending.reject(new Error('connection lost'));
  await assert.rejects(attempt, /not confirmed/);
  f.state.set('connected');
  await tick();
  assert.equal(f.writes.length, 6);
});
