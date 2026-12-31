import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient, DshPromptSubmissionError, backendReadiness } from '../vscode/out/dshClient.js';

function observable(value) {
  const listeners = new Set();
  return { getSnapshot: () => value, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { value = next; for (const fn of [...listeners]) fn(); }, listeners };
}
function fixture({ bound = true, phase = 'connected', openState = 'open' } = {}) {
  const connection = observable(phase);
  const session = observable({ openState, running: false, hasMore: false });
  const events = [];
  const sink = new Proxy({}, { get: (_, key) => (...args) => events.push([key, ...args]) });
  let begins = 0, calls = 0, abandoned = 0, ensures = 0;
  let retire;
  let dispatch = async () => ({ ok: true, value: {} });
  Object.assign(session, { beginSubmission(input) { begins++; retire = input.onRetire;
    return { requestId: `native-${begins}`, abandon() { abandoned++; } }; },
    prompt(...args) { calls++; return dispatch(...args); } });
  const graph = { connection: { state: connection }, dispose: async () => {}, remote: {},
    sessions: { list: observable({ ids: [], byId: {}, phase: 'ready' }) } };
  const canonical = { graph, disposers: [], requestAliases: new Map(), disposeProviderRemotes: async () => {},
    ...(bound ? { binding: { session, eventSource: observable({ entries: [] }) } } : {}) };
  const client = new DshClient(undefined, sink, { groups: [], default: {}, routableProviders: [] }, canonical);
  client.ensureSession = async () => { ensures++; };
  client.publishProviderAccounts = async () => {};
  return { client, canonical, connection, session, events,
    dispatch(fn) { dispatch = fn; }, observe() { retire({ reason: 'observed' }); },
    stats: () => ({ begins, calls, abandoned, ensures }) };
}
const disposition = expected => error => error instanceof DshPromptSubmissionError && error.disposition === expected;

test('readiness uses native Connection and Session, including unbound drafts', () => {
  assert.deepEqual(backendReadiness('connected'), { phase: 'connected', ready: true });
  assert.equal(backendReadiness('connecting', { openState: 'open' }).ready, false);
  assert.equal(backendReadiness('connected', { openState: 'opening' }).ready, false);
  const f = fixture({ bound: false });
  assert.deepEqual(f.events[0], ['backendConnection', { phase: 'connected', ready: true }]);
  f.client.dispose();
  assert.equal(f.connection.listeners.size, 0);
});

test('offline prompt cannot create a session, upload, or begin submission; reconnect never replays it', async () => {
  const f = fixture({ bound: false, phase: 'connecting' });
  await assert.rejects(f.client.prompt('draft', 'external'), disposition('notSent'));
  assert.deepEqual(f.stats(), { begins: 0, calls: 0, abandoned: 0, ensures: 0 });
  f.connection.set('connected');
  assert.equal(f.stats().calls, 0);
});

test('an open Session is not ready while connecting; one explicit submit works after resume', async () => {
  const f = fixture({ phase: 'connecting' });
  await assert.rejects(f.client.prompt('message', 'external'), disposition('notSent'));
  f.connection.set('connected');
  await f.client.prompt('message', 'external');
  assert.equal(f.stats().calls, 1);
  assert.equal(f.stats().begins, 1);
});

test('readiness is checked again after lazy Session preparation', async () => {
  const f = fixture();
  f.client.ensureSession = async () => { f.connection.set('connecting'); };
  await assert.rejects(f.client.prompt('message', 'external'), disposition('notSent'));
  assert.equal(f.stats().begins, 0);
  assert.equal(f.stats().calls, 0);
});

test('dropped ACK retains a bounded alias and restored authoritative history reconciles it without retry', async () => {
  const f = fixture();
  f.dispatch(async () => ({ ok: false, error: { code: 'gateway/internal', message: 'internal' } }));
  await assert.rejects(f.client.prompt('message', 'external'), disposition('unconfirmed'));
  assert.equal(f.stats().abandoned, 1);
  assert.equal(f.canonical.requestAliases.get('native-1'), 'external');
  f.connection.set('connecting'); f.connection.set('connected');
  const history = JSON.parse(JSON.stringify([{ type: 'event', event: { type: 'user/message', time: 123,
    data: { source: { rpcId: 'native-1' }, content: [{ type: 'text', text: 'message' }] } } }]));
  f.client.retireCanonicalSubmissions(history);
  assert.equal(f.canonical.requestAliases.size, 0);
  assert.equal(f.events.find(event => event[0] === 'userCommitted')[1], 'external');
  assert.equal(f.stats().calls, 1);
});

test('canonical observation before slow failed ACK proves admission', async () => {
  const f = fixture();
  f.dispatch(async () => { f.observe(); throw new Error('lost ACK'); });
  await f.client.prompt('message', 'external');
  assert.equal(f.stats().abandoned, 0);
  assert.ok(f.events.some(event => event[0] === 'submissionObserved'));
});

test('disposing a pending request is not evidence of canonical admission', async () => {
  const f = fixture();
  let reject;
  f.dispatch(() => new Promise((_, no) => { reject = no; }));
  const pending = f.client.prompt('message', 'external');
  await Promise.resolve();
  f.client.dispose();
  reject(new Error('lost ACK'));
  await assert.rejects(pending, disposition('unconfirmed'));
  assert.equal(f.canonical.requestAliases.size, 0);
});

test('offline Stop and steer reject without cancellation or queue mutation', async () => {
  const f = fixture({ phase: 'connecting' });
  let mutations = 0;
  f.session.cancel = f.session.updateQueue = async () => { mutations++; return { ok: true, value: {} }; };
  await assert.rejects(f.client.stopAndClearQueue(), /reconnecting/);
  await assert.rejects(f.client.steerQueued('pending'), /reconnecting/);
  assert.equal(mutations, 0);
});

test('Session and Connection observers both publish readiness and dispose cleanly', async () => {
  const f = fixture({ openState: 'opening' });
  const projection = observable(undefined);
  f.session.projections = { faceOf: () => projection };
  f.client.acceptModelSelection = () => {};
  f.client.acceptContextPressure = () => {};
  f.client.acceptPermissionProjection = () => {};
  f.client.receiveCanonicalWindow = () => {};
  const opening = f.client.openCanonical();
  assert.equal(f.events.filter(event => event[0] === 'backendConnection').at(-1)[1].ready, false);
  f.session.set({ openState: 'open', running: false, hasMore: false });
  await opening;
  assert.equal(f.events.filter(event => event[0] === 'backendConnection').at(-1)[1].ready, true);
  f.connection.set('connecting');
  f.session.set({ openState: 'open', running: false, hasMore: false });
  assert.deepEqual(f.events.filter(event => event[0] === 'backendConnection').at(-1)[1], { phase: 'connecting', ready: false });
  f.client.dispose();
  assert.equal(f.connection.listeners.size, 0);
  assert.equal(f.session.listeners.size, 0);
  assert.equal(f.canonical.graph.sessions.list.listeners.size, 0);
  assert.equal(projection.listeners.size, 0);
});

test('an outage during preparation cannot replay intent even if already reconnected', async () => {
  const f = fixture();
  f.client.ensureSession = async () => { f.connection.set('connecting'); f.connection.set('connected'); };
  await assert.rejects(f.client.prompt('message', 'external'), disposition('notSent'));
  assert.equal(f.stats().calls, 0);
});

test('a stale provider failure cannot overwrite a newer offline status', async () => {
  const f = fixture();
  let reject;
  f.client.publishProviderAccounts = () => new Promise((_, no) => { reject = no; });
  f.connection.set('connecting'); f.connection.set('connected');
  f.connection.set('disconnected');
  reject(new Error('unavailable'));
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(f.events.filter(event => event[0] === 'status').at(-1), ['status', 'Disconnected; retrying…']);
});

test('malformed postdispatch envelopes preserve the alias as unconfirmed', async () => {
  for (const reply of [undefined, {}, { ok: false }, { ok: false, error: { code: 'gateway/badRequest' } }]) {
    const f = fixture();
    f.dispatch(async () => reply);
    await assert.rejects(f.client.prompt('message', 'external'), disposition('unconfirmed'));
    assert.equal(f.canonical.requestAliases.get('native-1'), 'external');
    assert.equal(f.stats().abandoned, 1);
    f.client.dispose();
  }
});

test('definite validation rejection remains an ordinary error', async () => {
  const f = fixture();
  f.dispatch(async () => ({ ok: false, error: { code: 'gateway/badRequest', message: 'invalid input' } }));
  await assert.rejects(f.client.prompt('message', 'external'), error => !(error instanceof DshPromptSubmissionError));
  assert.equal(f.canonical.requestAliases.size, 0);
  assert.equal(f.stats().abandoned, 1);
});

test('uncertain aliases are bounded without evicting other in-flight aliases', async () => {
  const f = fixture();
  f.canonical.requestAliases.set('in-flight', 'active');
  f.dispatch(async () => { throw new Error('carrier failure'); });
  for (let index = 0; index < 66; index++) {
    await assert.rejects(f.client.prompt('message', `external-${index}`), disposition('unconfirmed'));
  }
  assert.equal(f.canonical.requestAliases.size, 65);
  assert.equal(f.canonical.requestAliases.get('in-flight'), 'active');
  f.client.dispose();
  assert.equal(f.canonical.requestAliases.size, 0);
});

test('interruption permanently closes old approval tokens even after reconnect', () => {
  const f = fixture();
  let closed = 0;
  const pending = { state: 'answerable', signal: new AbortController().signal,
    onAbort() { this.state = 'closed'; closed++; }, reject() {} };
  f.client.pendingApprovals.set('old', pending);
  assert.equal(f.client.canAnswerApproval('old'), true);
  f.connection.set('connecting'); f.connection.set('connected');
  assert.equal(f.client.canAnswerApproval('old'), false);
  assert.equal(closed, 1);
});
