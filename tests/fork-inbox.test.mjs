import assert from 'node:assert/strict';
import test from 'node:test';
import { ForkInboxJournalPending, forkInboxIds, assertForkChild, assertForkRemovalAccepted } from '../vscode/out/forkInbox.js';
const event = (seq, type, data = {}) => ({ type: 'event', event: { seq, type, data } });
const seed = event(1983, 'session/end-seed', { inherited: true });
const idle = { running: false, pendingSubmissions: [] };
const inbox = { 'next-turn': [{ id: 'futureZIP', source: { kind: 'user' }, content: [] }], 'next-step': [{ id: 'steering' }] };
const window = { entries: [event(1979, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: inbox['next-turn'] }), event(1982, 'turn/end'), seed] };
test('observed completed-turn prefix identifies both inherited queues without touching parent or content', () => {
  const original = structuredClone(inbox);
  assert.deepEqual(forkInboxIds(idle, window, inbox, 1982, 1983), ['futureZIP', 'steering']);
  assert.deepEqual(inbox, original);
  assert.deepEqual(forkInboxIds(idle, window, { 'next-turn': [], 'next-step': [] }, 1982, 1983), []);
});
test('partial cleanup retry accepts only deletion history and returns remaining inherited identities', () => {
  const retry = { entries: [...window.entries, event(1984, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })] };
  assert.deepEqual(forkInboxIds(idle, retry, { 'next-turn': [], 'next-step': inbox['next-step'] }, 1982, 1983), ['steering']);
});
test('own prompts, activity, running state and missing boundary fail before queue removal', () => {
  for (const [type, data] of [['user/message', {}], ['turn/start', {}], ['assistant/message', {}], ['agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [{ id: 'branch' }] }]]) {
    assert.throws(() => forkInboxIds(idle, { entries: [...window.entries, event(1984, type, data)] }, inbox, 1982, 1983));
  }
  assert.throws(() => forkInboxIds({ running: true }, window, inbox, 1982, 1983));
  assert.throws(() => forkInboxIds({ ...idle, pendingSubmissions: [{}] }, window, inbox, 1982, 1983));
  assert.throws(() => forkInboxIds(idle, { entries: [] }, inbox, 1982, 1983));
  assert.throws(() => forkInboxIds(idle, window, inbox, 100));
});
test('an inbox control frame ahead of the journal cannot expose branch-owned identities for removal', () => {
  const admission = event(1984, 'agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [{ id: 'branch-prompt' }] });
  const ahead = { 'next-turn': [...inbox['next-turn'], { id: 'branch-prompt' }], 'next-step': [] };
  assert.throws(() => forkInboxIds(idle, window, ahead, 1982, 1984), ForkInboxJournalPending);
  assert.throws(() => forkInboxIds(idle, { entries: [...window.entries, admission] }, ahead, 1982, 1984), /own inbox admissions/);
  assert.throws(() => forkInboxIds(idle, window, inbox, 1982, undefined), /watermark/);
  assert.throws(() => forkInboxIds(idle, window, inbox, 1982, 1982), /watermark/);
});
test('source and unknown targets and nonaccepted removals are rejected', () => {
  const list = { byId: { source: {}, child: {} } };
  const source = { entries: [event(0, 'user/message', { text: 'source' }), event(1, 'turn/end')] };
  const child = { entries: [...source.entries, event(2, 'session/end-seed', { inherited: true })] };
  assertForkChild(list, 'source', 'child', source, child, 1);
  assert.throws(() => assertForkChild(list, 'source', 'source', source, child, 1));
  assert.throws(() => assertForkChild(list, 'source', 'unknown', source, child, 1));
  assert.throws(() => assertForkChild(list, 'other', 'child', source, child, 1));
  for (const origin of ['subagent', 'side', 'rewind', 'future']) {
    assert.throws(() => assertForkChild({ byId: { source: {}, child: { origin, parentId: 'source' } } },
      'source', 'child', source, child, 1), /does not belong/);
  }
  assertForkChild({ byId: { source: { origin: 'rewind' }, child: {} } }, 'source', 'child', source, child, 1);
  assert.throws(() => assertForkChild({ byId: { source: {}, child: { parentId: 'foreign' } } }, 'source', 'child', source, child, 1));
  assert.throws(() => assertForkChild(list, 'source', 'child', source, { entries: [event(0, 'user/message', { text: 'foreign' }), ...child.entries.slice(1)] }, 1), /does not match/);
  assert.throws(() => assertForkChild(list, 'source', 'child', { entries: source.entries.slice(1) }, child, 1), /incomplete/);
  assert.throws(() => assertForkChild(list, 'source', 'child', source, { entries: child.entries.slice(1) }, 1), /incomplete/);
  assert.throws(() => assertForkChild(list, 'source', 'child', source, source, 1), /seed boundary/);
  assert.throws(() => assertForkChild(list, 'source', 'child', source, child, 0));
  assertForkRemovalAccepted({ accepted: true });
  for (const value of [{ accepted: false }, {}, undefined]) assert.throws(() => assertForkRemovalAccepted(value));
});

test('host intent selects an ordinary sibling; the canonical seed proves equivalence, not parent lineage', () => {
  const source = { entries: [event(0, 'user/message', { id: 'unique-source-message' }), event(1, 'turn/end')] };
  const seed = { entries: [...structuredClone(source.entries), event(2, 'session/end-seed', { inherited: true })] };
  const list = { byId: { source: {}, receiptChild: {}, sibling: {} } };
  // DSH deliberately retains neither a parent link nor a distinct inherited-prefix identity.
  // Only the host-owned persisted receipt chooses which equivalent child may be prepared.
  assertForkChild(list, 'source', 'receiptChild', source, seed, 1);
  assertForkChild(list, 'source', 'sibling', source, seed, 1);
});
