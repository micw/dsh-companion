import assert from 'node:assert/strict';
import test from 'node:test';
import { projectQueueDock, canSteerQueued, submitModeForGesture, submittedPromptText, sendActionForGesture } from '../src/queue';
const row = { id: 'one', requestId: 'request', text: '<img src=x>', placement: 'queued', sourceKind: 'user' };
test('removed stale echoes remain suppressed after a new submission; canonical reset restores authority', () => {
  const removed = new Set(['one']);
  assert.deepEqual(projectQueueDock([row], [{ requestId: 'new', mode: 'queue' }], new Set(), removed).items.map(x => x.requestId), ['new']);
  assert.equal(projectQueueDock([row], [], new Set(), new Set()).items.length, 1);
});
test('commit before acknowledgment suppresses provisional duplicates and aliases', () => {
  assert.equal(projectQueueDock([row], [{ requestId: 'request', mode: 'queue' }], new Set(['request']), new Set()).items.length, 0);
  assert.equal(projectQueueDock([row], [{ requestId: 'request', mode: 'queue' }], new Set(), new Set()).items.length, 1);
});
test('last takeback identity excludes context and steering; steering preserves occurrence identity', () => {
  const result = projectQueueDock([row, { ...row, id: 'two' }, { ...row, id: 'context', sourceKind: 'agent-message' }], [], new Set(), new Set());
  assert.equal(result.lastQueuedId, 'two'); assert.equal(result.items[0].text, '<img src=x>');
  assert.equal(canSteerQueued(row, true), true); assert.equal(canSteerQueued({ placement: 'steering' }, true), false);
});
test('exact send gestures preserve VSCode idle, running and compaction semantics', () => {
  assert.equal(submitModeForGesture(false, true), 'queue'); assert.equal(submitModeForGesture(true, true), 'steer');
  assert.equal(submitModeForGesture(false, false, '!now'), 'steer'); assert.equal(submitModeForGesture(false, false, '!now', true), 'queue');
  assert.equal(submittedPromptText('! now ! '), 'now !'); assert.equal(submittedPromptText(' hello ! '), 'hello !');
  assert.equal(sendActionForGesture(true, false).label, 'Queue'); assert.equal(sendActionForGesture(false, false).label, 'Send');
});
