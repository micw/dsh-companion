import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const renderer = readFileSync(new URL('../vscode/media/main.js', import.meta.url), 'utf8');
const start = renderer.indexOf('const restored = vscode.getState() ?? {};');
const end = renderer.indexOf('forkDraftBanner.hidden =', start);
assert.ok(start >= 0 && end > start);
function restore(value) {
  const context = vm.createContext({ vscode: { getState: () => value },
    isRecord: value => typeof value === 'object' && value !== null && !Array.isArray(value) });
  vm.runInContext(renderer.slice(start, end) + '\nglobalThis.result = state;', context);
  return JSON.parse(JSON.stringify(context.result));
}

test('legacy automatic process disclosures reset without discarding child or statistics choices', () => {
  const state = restore({ version: 3, sessionId: 'same-session',
    disclosures: { 'turn:1': true, 'turn:1:process:1': true, 'turn:2': false,
      'turn:1:reasoning:note': true, 'turn:1:usage': false, 'session-cost': true },
    processOpenByTurn: { 1: true, 3: true } });
  assert.deepEqual(state.disclosures, { 'turn:1:reasoning:note': true, 'turn:1:usage': false, 'session-cost': true });
  assert.equal(state.sessionId, 'same-session');
  assert.equal(state.version, 3, 'fork-draft/editor envelope compatibility stays unchanged');
  assert.equal(state.disclosurePolicyVersion, 1);
});

test('current policy restores only explicit boolean choices, including manually opened process groups', () => {
  const state = restore({ disclosurePolicyVersion: 1, disclosures: { 'turn:1': true,
    'turn:1:process:1': false, 'turn:1:reasoning:note': true, invalid: 'true' }, processOpenByTurn: { 2: true } });
  assert.deepEqual(state.disclosures, { 'turn:1': true, 'turn:1:process:1': false, 'turn:1:reasoning:note': true });
});

for (const version of [undefined, '1', 0, 2]) test(`unrecognized disclosure provenance ${String(version)} cannot restore automatic open state`, () => {
  assert.deepEqual(restore({ disclosurePolicyVersion: version, disclosures: { 'turn:1': true, other: false } }).disclosures, { other: false });
});

test('migration is idempotent and later manual process choices survive another reload', () => {
  const initial = restore({ disclosures: { 'turn:1': true } });
  assert.deepEqual(restore(initial), initial);
  initial.disclosures['turn:1'] = true;
  assert.deepEqual(restore(initial).disclosures, { 'turn:1': true });
  const forkDraft = { sourceSessionId: 'source', atSeq: 4 };
  assert.deepEqual(restore({ forkDraft }).forkDraft, forkDraft);
});
