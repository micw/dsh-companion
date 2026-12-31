import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isGoalActionMessage, applyGoalAction } from '../vscode/out/goalActions.js';

const ref = { id: 'goal-123', revision: 3 };
const clear = { type: 'goalAction', requestId: randomUUID(), ...ref, action: 'clear' };
const paused = { ...ref, phase: 'paused', activation: 'unknown' };

test('panel actions are limited to the exact goal revision and expected fields', () => {
  for (const action of ['pause', 'resume', 'clear']) assert.ok(isGoalActionMessage({ ...clear, action }));
  assert.ok(isGoalActionMessage({ ...clear, action: 'edit', objective: 'New goal' }));
  for (const patch of [{ sessionId: 'other' }, { revision: 0 }, { revision: 1.5 }, { id: '' }, { action: 'edit' },
    { action: 'edit', objective: '   ' }, { action: 'edit', objective: 'a'.repeat(65537) }, { objective: 'unexpected' },
    { action: 'complete' }, { requestId: 'not-an-id' }, { type: 'submit' }]) {
    assert.equal(isGoalActionMessage({ ...clear, ...patch }), false);
  }
});

test('clear requires human confirmation and rechecks the bound goal before dispatch', async () => {
  const calls = [];
  const client = { updateGoal: async request => calls.push(request) };
  assert.equal(await applyGoalAction(clear, client, () => paused, async () => false), 'cancelled');
  for (const replacement of [null, { ...paused, revision: 4 }, { ...paused, id: 'other' }]) {
    let goal = paused;
    await assert.rejects(applyGoalAction(clear, client, () => goal, async () => { goal = replacement; return true; }), /Goal changed/);
  }
  assert.deepEqual(calls, []);
  assert.equal(await applyGoalAction(clear, client, () => paused, async () => true), 'success');
  assert.equal(await applyGoalAction({ ...clear, action: 'resume' }, client, () => paused, () => assert.fail()), 'success');
  assert.deepEqual(calls, [{ ...ref, action: 'clear' }, { ...ref, action: 'resume' }]);
});
