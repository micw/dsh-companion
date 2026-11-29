import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
function between(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
// Execute production state transitions and handlers, not a second connection model.
function fixture() {
  const posts = [];
  const status = { dataset: {} };
  const prompt = { value: 'preserved draft' };
  const context = vm.createContext({ status, prompt, posts,
    output: { querySelectorAll: () => [] }, sharedTranscript: { refreshHostCapabilities() {} },
    clearFullAccessRequests() {}, updateInputAvailability() {}, renderPermissionSelect() {}, renderQueue() {},
    modelPicker: { hidden: true }, renderModelPicker() {},
    activityStatusText: ({ hostStatus }) => hostStatus,
    pendingSubmissions: new Map(), vscode: { postMessage: message => posts.push(message) },
  });
  vm.runInContext(`${between('let clientReady = false;', 'let sending = false;')}
    let hostStatus = 'Connecting…', running = false, compacting = false, activeSubmissionId;
    ${between('function renderActivityStatus()', 'function saveState()')}
    function receive(message) {
      ${between("  if (message.type === 'backendConnection')", '  if (applySharedTranscriptMessage(message))')}
      if (message.type === 'connected') { clientReady = true; return; }
      ${between("  if (message.type === 'submissionFailed') {", "  if (message.type === 'restoreSubmission')")}
      ${between("  if (message.type === 'submissionObserved') {", "  if (message.type === 'running')")}
      if (message.type === 'status') { hostStatus = message.text; renderActivityStatus(); }
    }
    function ready() { return backendReady(); }
  `, context);
  return { context, posts, status, prompt, receive: message => context.receive(message) };
}
const snapshot = (phase, ready) => ({ type: 'backendConnection', phase, ready });

test('legacy startup readiness yields to the first authoritative structured snapshot', () => {
  const f = fixture();
  assert.equal(f.context.ready(), false);
  f.receive({ type: 'connected' });
  assert.equal(f.context.ready(), true);
  f.receive(snapshot('connected', false));
  assert.equal(f.context.ready(), false);
  f.receive({ type: 'connected' });
  assert.equal(f.context.ready(), false);
  assert.equal(f.status.textContent, 'Reconnecting to DSH…');
  f.receive(snapshot('connected', true));
  assert.equal(f.context.ready(), true);
  assert.equal(f.status.textContent, 'Connected');
  assert.equal(f.prompt.value, 'preserved draft');
  assert.deepEqual(f.posts, []);
});

test('malformed snapshots cannot change readiness', () => {
  const f = fixture();
  f.receive(snapshot('connected', true));
  for (const message of [snapshot('unknown', false), snapshot('connecting', true),
    snapshot('disconnected', 0), { ...snapshot('disconnected', false), url: 'https://invalid.test' },
    { type: 'backendConnection', ready: false }]) f.receive(message);
  assert.equal(f.context.ready(), true);
});

test('uncertainty survives reconnect, has status priority, and never replays a submission', () => {
  const f = fixture();
  f.receive({ type: 'submissionFailed', requestId: 'one', disposition: 'unconfirmed' });
  f.receive(snapshot('connecting', false));
  assert.equal(f.status.textContent, 'Reconnecting to DSH…');
  f.receive(snapshot('connected', true));
  assert.match(f.status.textContent, /last message was not confirmed/);
  f.receive({ type: 'status', text: 'Provider usage failed' });
  assert.match(f.status.textContent, /last message was not confirmed/);
  f.receive({ type: 'submissionObserved', requestId: 'one' });
  assert.equal(f.status.textContent, 'Provider usage failed');
  f.receive({ type: 'submissionFailed', requestId: 'one', disposition: 'unconfirmed' });
  assert.doesNotMatch(f.status.textContent, /not confirmed/);
  assert.deepEqual(f.posts, []);
  assert.equal(f.prompt.value, 'preserved draft');
});

test('an unconfirmed request alone does not claim that a connection was restored', () => {
  const f = fixture();
  f.receive(snapshot('connected', true));
  f.receive({ type: 'submissionFailed', requestId: 'one', disposition: 'unconfirmed' });
  assert.match(f.status.textContent, /Last message was not confirmed/);
  assert.doesNotMatch(f.status.textContent, /restored|Reconnecting/);
});

test('ordinary provider failures and definitely unsent submissions do not infer network loss', () => {
  const f = fixture();
  f.receive(snapshot('connected', true));
  for (const disposition of ['rejected', 'notSent', undefined]) {
    f.receive({ type: 'submissionFailed', requestId: disposition ?? 'legacy', disposition });
    assert.equal(f.context.ready(), true);
    assert.doesNotMatch(f.status.textContent, /Reconnecting|not confirmed/);
  }
});

test('offline queue and model handlers refuse direct invocation without posting', () => {
  const f = fixture();
  vm.runInContext(`
    let hostQueue = [{ id: 'queued' }], stopping = false, modelSelecting = false;
    const pendingQueueActions = new Map();
    ${between('function requestQueueAction(', 'function ')}
  `, f.context);
  vm.runInContext(between('function submitModelSelection(', 'function renderSessionInformation()'), f.context);
  f.context.requestQueueAction('queued', 'remove');
  f.context.submitModelSelection('provider', 'model');
  assert.deepEqual(f.posts, []);
});

test('uncertainty and recent canonical observations remain bounded and ephemeral', () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.receive({ type: 'submissionFailed', requestId: String(i), disposition: 'unconfirmed' });
  assert.equal(vm.runInContext('unconfirmedSubmissions.size', f.context), 64);
  for (let i = 0; i < 100; i++) f.receive({ type: 'submissionObserved', requestId: String(i) });
  assert.equal(vm.runInContext('observedSubmissions.size', f.context), 64);
  assert.equal(vm.runInContext('unconfirmedSubmissions.size', f.context), 0);
});
