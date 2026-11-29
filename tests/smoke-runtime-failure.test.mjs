import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeSmokeTurnFailure } from '../scripts/smoke-runtime-failure.mjs';

test('smoke reports canonical terminal failures without copying model requests or extra metadata', () => {
  const events = [{ type: 'request/header', data: { secret: 'must-not-copy' } }, {
    type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: {
      code: 'UNKNOWN', message: 'Cannot resolve provider module', status: 503,
      request: { authorization: 'must-not-copy' }, cause: 'must-not-copy',
    } } },
  }];
  assert.deepEqual(runtimeSmokeTurnFailure(events), {
    turn: 1, code: 'UNKNOWN', message: 'Cannot resolve provider module', status: 503,
  });
});

test('smoke uses the latest terminal event and bounds failure text', () => {
  const failed = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'x'.repeat(3000) } } } };
  assert.equal(runtimeSmokeTurnFailure([failed]).message.length, 2000);
  assert.equal(runtimeSmokeTurnFailure([failed, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }]), undefined);
  assert.equal(runtimeSmokeTurnFailure([]), undefined);
});
