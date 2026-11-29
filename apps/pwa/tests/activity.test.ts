import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityController } from '../src/activity';
function fixture() {
  const activity = new ActivityController();
  return { activity, event: (type: string, ...args: unknown[]) => activity.event({ type, args }), process: (event: unknown) => activity.event({ type: 'process', args: [event] }), text: () => activity.presentation('connected', true).text };
}
for (const outcome of ['allowed-once', 'rejected', 'cancelled', 'unavailable']) test(`approval ${outcome} projects only authorized pending execution`, () => {
  const f = fixture(); f.event('running', true);
  const call = () => f.process({ type: 'tool-call', turn: 1, callId: 'edit', name: 'edit', detail: '' });
  call();
  f.process({ type: 'approval-asked', turn: 1, id: 'approval', callId: 'edit', toolName: 'edit' });
  f.process({ type: 'approval-pending', turn: 1, token: 'token', callId: 'edit', toolName: 'edit', state: 'answerable' });
  f.process({ type: 'approval-decided', turn: 1, id: 'unrelated', outcome: 'rejected' }); assert.equal(f.text(), 'Waiting for approval');
  f.process({ type: 'approval-decided', turn: 1, id: 'approval', outcome });
  assert.equal(f.text(), outcome === 'allowed-once' ? 'Running edit' : 'Waiting for model…');
  call(); assert.equal(f.text(), outcome === 'allowed-once' ? 'Running edit' : 'Waiting for model…');
});
test('settled calls and approval tokens cannot be resurrected by late duplicates', () => {
  const f = fixture(); f.event('running', true);
  const call = (callId: string, turn = 1) => f.process({ type: 'tool-call', turn, callId, name: callId, detail: '' });
  const result = (callId: string) => f.process({ type: 'tool-result', turn: 1, callId, detail: '', isError: false });
  result('early'); call('early'); assert.equal(f.text(), 'Waiting for model…');
  call('a'); call('b'); result('a'); call('a'); assert.equal(f.text(), 'Running b');
  result('b'); assert.equal(f.text(), 'Waiting for model…');
  const pending = (token: string, state = 'answerable') => f.process({ type: 'approval-pending', turn: 1, token, toolName: 'read', state });
  pending('closed', 'closed'); pending('closed'); assert.equal(f.text(), 'Waiting for model…');
  pending('fresh'); assert.equal(f.text(), 'Waiting for approval'); pending('fresh', 'closed');
  f.process({ type: 'approval-asked', turn: 1, id: 'decision', toolName: 'read', callId: 'approved' });
  f.process({ type: 'approval-pending', turn: 1, token: 'approved-token', toolName: 'read', callId: 'approved', state: 'answerable' });
  f.process({ type: 'approval-decided', turn: 1, id: 'decision', outcome: 'allowed-once' });
  f.process({ type: 'approval-pending', turn: 1, token: 'approved-token', toolName: 'read', callId: 'approved', state: 'answerable' });
  assert.equal(f.text(), 'Waiting for model…');
  call('a', 2); assert.equal(f.text(), 'Running a');
});
test('canonical running, reasoning, streaming and parallel tools project activity', () => {
  const f = fixture(); assert.equal(f.text(), 'Connected');
  f.event('running', true); assert.equal(f.text(), 'Waiting for model…');
  f.process({ type: 'reasoning', turn: 1, id: 'r', text: 'private', append: true }); assert.equal(f.text(), 'Thinking…');
  f.event('assistantDelta', 'Hello'); assert.equal(f.text(), 'Receiving response…');
  f.process({ type: 'status', turn: 1, id: 'r', step: 1, kind: 'reasoning-token-progress', basis: 'reported', totalTokens: 12, retroactive: true }); assert.equal(f.text(), 'Receiving response…');
  const call = (callId: string) => f.process({ type: 'tool-call', turn: 1, callId, name: 'read', detail: 'private arguments' });
  call('a'); call('a'); assert.equal(f.text(), 'Running read'); call('b'); assert.equal(f.text(), 'Running 2 tools');
  f.process({ type: 'tool-result', turn: 1, callId: 'a', detail: '', isError: true }); assert.equal(f.text(), 'Running read');
  f.process({ type: 'tool-result', turn: 1, callId: 'b', detail: 'background job id', isError: false }); assert.equal(f.text(), 'Waiting for model…');
  f.event('running', false); assert.equal(f.text(), 'Connected');
});
test('restore and prepend never authorize historical activity; stale turns are ignored', () => {
  const f = fixture();
  f.process({ type: 'tool-call', turn: 1, callId: 'a', name: 'old', detail: '' }); assert.equal(f.text(), 'Connected');
  f.event('running', false); f.event('running', true);
  f.process({ type: 'reasoning', turn: 2, id: 'r', text: '', append: true });
  f.process({ type: 'tool-call', turn: 1, callId: 'a', name: 'old', detail: '' }); assert.equal(f.text(), 'Thinking…');
  f.event('historyPrependStart'); f.event('running', false); f.event('compacting', true); f.event('historyPrependEnd'); assert.equal(f.text(), 'Thinking…');
  f.event('reset'); assert.equal(f.text(), 'Connected');
});
test('approval decisions and results retire only matching concurrent approvals', () => {
  const f = fixture(); f.event('running', true);
  const pending = (token: string, callId?: string) => f.process({ type: 'approval-pending', turn: 1, token, callId, toolName: 'read', state: 'answerable' });
  f.process({ type: 'approval-asked', turn: 1, id: 'decision-a', toolName: 'read', callId: 'a' });
  pending('a-token', 'a'); pending('b-token', 'b'); pending('unknown'); pending('a-token', 'a');
  const decided = () => f.process({ type: 'approval-decided', turn: 1, id: 'decision-a', outcome: 'allowed-once' });
  decided(); decided(); assert.equal(f.text(), 'Waiting for approval');
  f.process({ type: 'tool-result', turn: 1, callId: 'b', detail: '', isError: true }); assert.equal(f.text(), 'Waiting for approval');
  f.process({ type: 'approval-pending', turn: 1, token: 'unknown', toolName: 'read', state: 'closed' }); assert.equal(f.text(), 'Waiting for model…');
  pending('result-only', 'c'); f.process({ type: 'tool-result', turn: 1, callId: 'c', detail: '', isError: false }); assert.equal(f.text(), 'Waiting for model…');
});
for (const type of ['turn-end', 'turn-incomplete']) test(`${type} prevents cached running ghost activity`, () => {
  const f = fixture(); f.event('running', true); f.event('assistantDelta', ' \n\t'); assert.equal(f.text(), 'Waiting for model…');
  f.process({ type, turn: 1, time: 1 }); assert.equal(f.text(), 'Connected');
  f.event('running', true); assert.equal(f.text(), 'Connected');
  f.event('running', false); f.event('running', true); assert.equal(f.text(), 'Waiting for model…');
  f.process({ type, turn: 1, time: 1 }); f.process({ type: 'turn-start', turn: 2, time: 2 }); assert.equal(f.text(), 'Waiting for model…');
});
test('approval, compaction and transport have independent precedence', () => {
  const f = fixture(); f.event('running', true);
  f.process({ type: 'approval-pending', turn: 1, token: 'token', toolName: 'read', state: 'answerable' });
  assert.equal(f.text(), 'Waiting for approval'); assert.equal(f.activity.presentation('connected', true).busy, false);
  f.process({ type: 'approval-pending', turn: 1, token: 'token', toolName: 'read', state: 'closed' }); assert.equal(f.text(), 'Waiting for model…');
  f.event('running', false); f.event('compacting', true); assert.equal(f.text(), 'Compacting context…');
  assert.equal(f.activity.presentation('reconnecting', true).text, 'Reconnecting…');
  assert.equal(f.activity.presentation('login', true).text, 'Login required');
  assert.equal(f.activity.presentation('connected', false).text, 'Choose a session');
});
