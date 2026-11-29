import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
const start = source.indexOf('function applySharedTranscriptMessage(message) {');
const end = source.indexOf('\nfunction hasWaitingQueue()', start);
assert.ok(start >= 0 && end > start);
function fixture() {
  const events = [];
  const context = vm.createContext({
    sharedTranscript: { event: event => events.push(event) },
    validImageRefs: value => Array.isArray(value),
    pendingSubmissions: new Map(), committedRequestIds: new Set(),
    observeSubmission() {}, renderQueue() {}, followOutput() {}, scheduleStickyPrompt() {},
    activeTurn: undefined,
    hostQueue: [{ id: 'committed' }, { id: 'unrelated' }, { id: 'request-match', requestId: 'request' }],
  });
  vm.runInContext(source.slice(start, end), context);
  return { context, events, apply: message => context.applySharedTranscriptMessage(message) };
}

test('compatibility transcript wire preserves canonical human occurrence IDs in live and restore', () => {
  const f = fixture();
  f.apply({ type: 'message', role: 'user', text: 'Prompt', turn: 1, messageId: 'restored' });
  f.apply({ type: 'userCommitted', text: 'Prompt', turn: 1, messageId: 'committed' });
  assert.equal(f.events[0].args[6], 'restored');
  assert.equal(f.events[1].args[6], 'committed');
  assert.deepEqual(Array.from(f.context.hostQueue, item => item.id), ['unrelated', 'request-match']);
  f.apply({ type: 'userCommitted', text: 'Prompt', turn: 1, requestId: 'request' });
  assert.deepEqual(Array.from(f.context.hostQueue, item => item.id), ['unrelated']);
});

test('only validated explicit queue removal acknowledgements retire a dock item', () => {
  const ackStart = source.indexOf("  if (message.type === 'queueItemRemoved') {");
  const ackEnd = source.indexOf("  if (message.type === 'queueItemSteered') {", ackStart);
  assert.ok(ackStart >= 0 && ackEnd > ackStart);
  const context = vm.createContext({
    pendingQueueActions: new Map(), removedQueueIds: new Set(), pendingSubmissions: new Map(),
    hostQueue: [{ id: 'waiting' }], syncPendingAgentRows() {}, updateInputAvailability() {}, renderQueue() {},
  });
  vm.runInContext(`function receive(message) { ${source.slice(ackStart, ackEnd)} }`, context);
  context.receive({ type: 'queueItemRemoved', itemId: 'waiting', action: 'unknown' });
  context.receive({ type: 'queueItemRemoved', itemId: 'waiting', action: 'remove', requestId: 123 });
  assert.equal(context.hostQueue.length, 1);
  context.receive({ type: 'queueItemRemoved', itemId: 'waiting', action: 'remove' });
  assert.ok(context.removedQueueIds.has('waiting'));
  assert.equal(context.hostQueue.length, 0);
});

test('waiting steering stays above the queue without Steer, and only the last queued row offers composer Edit', () => {
  const element = () => ({ children: [], dataset: {}, append(...items) { this.children.push(...items); },
    replaceChildren() { this.children = []; }, setAttribute() {}, addEventListener(_event, action) { this.click = action; } });
  const queue = element();
  const post = [];
  const items = [['steering', 'steering'], ['first', 'queued'], ['last', 'queued']].map(([id, placement]) =>
    ({ id, placement, sourceKind: 'user', takeBackAvailable: true, text: id }));
  const context = vm.createContext({
    document: { createElement: element }, queue, hostQueue: items, sharedTranscript: { pendingContextIds: new Set() },
    committedAgentIds: new Set(), removedQueueIds: new Set(), committedRequestIds: new Set(), pendingSubmissions: new Map(),
    projectQueueDock: rows => ({ items: rows, lastQueuedId: 'last' }), queueNotice: undefined, running: true,
    canSteerQueued: (item, active) => item.placement === 'queued' && active,
    stopping: false, pendingQueueActions: new Map(), prompt: { value: '' }, pendingImages: [], backendReady: () => true,
    appendImageGallery() {}, updateInputAvailability() {}, vscode: { postMessage: message => post.push({ ...message }) },
  });
  const start = source.indexOf('function renderQueue()');
  vm.runInContext(source.slice(start, source.indexOf('function syncPendingAgentRows()', start)), context);
  context.renderQueue();
  const actions = row => row.children.at(-1).children;
  assert.deepEqual(queue.children.map(row => actions(row).map(button => button.textContent)),
    [['Remove'], ['Steer', 'Remove'], ['Steer', 'Remove', 'Edit']]);
  actions(queue.children[1])[0].click();
  context.pendingQueueActions.clear();
  context.renderQueue();
  actions(queue.children[2])[2].click();
  assert.deepEqual(post, [{ type: 'queueAction', itemId: 'first', action: 'steer' },
    { type: 'queueAction', itemId: 'last', action: 'takeBack' }]);
});

test('malformed occurrence IDs cannot mutate the queue or reconcile a submission', () => {
  const f = fixture();
  for (const messageId of ['', 123, {}, null]) {
    f.apply({ type: 'message', role: 'user', text: 'Prompt', turn: 1, messageId });
    f.apply({ type: 'userCommitted', text: 'Prompt', turn: 1, requestId: 'request', messageId });
  }
  assert.equal(f.events.length, 0);
  assert.equal(f.context.committedRequestIds.size, 0);
  assert.equal(f.context.hostQueue.length, 3);
});
