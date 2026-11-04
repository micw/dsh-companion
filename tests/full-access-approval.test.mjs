import assert from 'node:assert/strict';
import test from 'node:test';
import { createFullAccessApprovalHandler } from '../vscode/out/fullAccessApproval.js';

const token = '53baee11-f022-4f4b-8858-8ae267625c4c';
const requestId = '63baee11-f022-4f4b-8858-8ae267625c4c';
const message = { type: 'approveWithFullAccess', token, requestId };
function fixture() {
  const calls = [];
  const state = { live: true, current: true, supported: true, confirmed: true };
  const client = {
    sessionId: 'session',
    canAnswerApproval: () => state.live,
    canSelectPermission: () => state.supported,
    selectPermission: async preset => { calls.push(preset); },
    answerApproval: (value, outcome) => { calls.push([value, outcome]); return state.live; },
  };
  const dependencies = {
    client: Promise.resolve(client),
    isCurrent: () => state.current,
    confirm: async () => { calls.push('confirm'); return state.confirmed; },
  };
  return { calls, state, client, dependencies, handler: () => createFullAccessApprovalHandler(dependencies) };
}

test('confirmation precedes permission command and one-shot answer; spent token cannot be replayed', async () => {
  const f = fixture(); const handle = f.handler();
  assert.equal((await handle(message)).status, 'accepted');
  assert.deepEqual(f.calls, ['confirm', 'danger-full-access', [token, 'allowed-once']]);
  assert.equal((await handle({ ...message, requestId: token })).status, 'unavailable');
  assert.equal(f.calls.length, 3);
});

test('unavailable pending request, panel or catalog never prompts', async () => {
  for (const key of ['live', 'current', 'supported']) {
    const f = fixture(); f.state[key] = false;
    assert.equal((await f.handler()(message)).status, 'unavailable');
    assert.deepEqual(f.calls, []);
  }
});

test('cancel performs no mutation and allows a fresh request retry', async () => {
  const f = fixture(); const handle = f.handler(); f.state.confirmed = false;
  assert.equal((await handle(message)).status, 'cancelled');
  f.state.confirmed = true;
  assert.equal((await handle({ ...message, requestId: token })).status, 'accepted');
});

test('single flight rejects another request for the same pending token', async () => {
  const f = fixture(); let release;
  f.dependencies.confirm = () => new Promise(resolve => { release = resolve; });
  const handle = f.handler(); const first = handle(message);
  await Promise.resolve();
  assert.equal((await handle({ ...message, requestId: token })).status, 'unavailable');
  release(true);
  assert.equal((await first).status, 'accepted');
});

test('expiry and catalog changes during confirmation prevent permission command', async () => {
  for (const [key, expected] of [['live', 'unavailable'], ['current', 'unavailable'], ['supported', 'permission-failed']]) {
    const f = fixture();
    f.dependencies.confirm = async () => { f.state[key] = false; return true; };
    assert.equal((await f.handler()(message)).status, expected);
    assert.deepEqual(f.calls, []);
  }
});

test('permission transport failure is unknown, sanitized, and never approves', async () => {
  const f = fixture();
  f.client.selectPermission = async () => { throw new Error('private-secret'); };
  const result = await f.handler()(message);
  assert.equal(result.status, 'permission-state-unknown');
  assert.equal(JSON.stringify(result).includes('private-secret'), false);
  assert.deepEqual(f.calls, ['confirm']);
});

test('expiry, disposal or session replacement during permission command never answers or rolls back', async () => {
  for (const mutate of [f => { f.state.live = false; }, f => { f.state.current = false; }, f => { f.client.sessionId = 'other'; }]) {
    const f = fixture();
    f.client.selectPermission = async preset => { f.calls.push(preset); mutate(f); };
    assert.equal((await f.handler()(message)).status, 'permission-changed-approval-unavailable');
    assert.deepEqual(f.calls, ['confirm', 'danger-full-access']);
  }
});
