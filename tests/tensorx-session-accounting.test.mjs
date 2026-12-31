import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient, parseCostSummary } from '../vscode/out/dshClient.js';

// Public synthetic settlements, not a second implementation of provider pricing.
const accounting = nanos => ({ scope: 'call', costs: [{
  kind: 'estimated', amount: { currency: 'USD', nanos }, source: 'tensorx-model-info',
}] });
const usage = { inputTokens: 20, cacheReadTokens: 80, outputTokens: 5 };
const record = (seq, type, data) => ({ type: 'event', event: { seq, type, data, time: seq * 100 } });
function settlement(seq, step, nanos, failed = false) {
  const cost = accounting(nanos);
  return record(seq, failed ? 'assistant/attempt' : 'assistant/message', {
    turn: 1, step, usage, accounting: cost,
    stream: [
      { type: 'chunk', time: seq * 100 - 2, chunk: { type: 'usage', usage } },
      { type: 'chunk', time: seq * 100 - 1, chunk: { type: 'accounting', accounting: structuredClone(cost) } },
    ],
    ...(failed ? {} : { message: { role: 'assistant', source: { kind: 'model', provider: 'tensorx', model: 'synthetic-model' },
      content: [{ type: 'text', text: 'Synthetic answer' }] } }),
  });
}
function fixture() {
  const events = [];
  const sink = new Proxy({}, { get: (_target, type) => (...args) => events.push({ type, args }) });
  const catalog = { default: { provider: 'tensorx', model: 'synthetic-model' }, routableProviders: ['tensorx'], groups: [], failures: [] };
  const client = Reflect.construct(DshClient, [undefined, sink, catalog, { requestAliases: new Map(), disposers: [], graph: { connection: { state: { getSnapshot: () => 'connected', subscribe: () => () => {} } } } }]);
  return {
    events,
    receive: (entry, restored = false) => Reflect.get(client, 'receiveHistoryRecord').call(client, entry, restored),
    chunk: chunk => Reflect.get(client, 'receiveCanonicalEntry').call(client, {
      type: 'transient', event: { type: 'assistant/live-chunk', time: 250,
        data: { turn: 1, step: 1, attemptId: 'synthetic-attempt', chunk } },
    }, false),
    summary: () => events.find(event => event.type === 'process' && event.args[0].type === 'turn-summary')?.args[0].summary,
  };
}
function replay(entries, restored) {
  const f = fixture();
  for (const entry of entries) {
    if (!restored && entry.event.type.startsWith('assistant/')) {
      f.chunk({ type: 'usage', usage });
      f.chunk({ type: 'accounting', accounting: entry.event.data.accounting });
    }
    f.receive(structuredClone(entry), restored);
  }
  return f;
}
const start = () => [record(1, 'turn/start', { turn: 1 }), record(2, 'step/start', { turn: 1, step: 1 })];
const end = seq => record(seq, 'turn/end', { turn: 1, reason: { kind: 'completed' } });

for (const failed of [false, true]) {
  test(`TensorX canonical ${failed ? 'failed attempt and retry' : 'multiple calls'} preserve estimated call costs live and restored`, () => {
    // A later metadata generation may price an identical usage differently. Restore
    // must retain each recorded settlement, not reprice either call from a catalog.
    const entries = [...start(), settlement(3, 1, 123, failed),
      record(4, 'step/start', { turn: 1, step: 2 }), settlement(5, 2, 456), end(6)];
    const original = structuredClone(entries);
    const live = replay(entries, false);
    const restored = replay(entries, true);
    assert.deepEqual(live.summary(), restored.summary());
    assert.deepEqual(entries, original);
    const summary = restored.summary();
    assert.deepEqual(summary.cost.totals, [{ currency: 'USD', nanos: 579 }]);
    assert.deepEqual(summary.cost.breakdown, [{ kind: 'estimated', currency: 'USD', nanos: 579, calls: 2 }]);
    assert.deepEqual(summary.cost.details, [{ scope: 'call', kind: 'estimated', currency: 'USD', nanos: 579,
      calls: 2, routes: ['tensorx/synthetic-model'], sources: ['tensorx-model-info'] }]);
    assert.equal(live.events.some(event => event.type === 'sessionCost'), false,
      'history accounting must not invent a second canonical session-cost aggregate');
  });
}

test('TensorX turn accounting falls back to persisted stream and labels incomplete coverage', () => {
  const streamOnly = settlement(3, 1, 123);
  delete streamOnly.event.data.accounting;
  const complete = [...start(), streamOnly, end(4)];
  assert.deepEqual(replay(complete, true).summary().cost.totals, [{ currency: 'USD', nanos: 123 }]);
  const missing = settlement(5, 2, 456);
  delete missing.event.data.accounting;
  missing.event.data.stream = [];
  const partial = [...start(), streamOnly, record(4, 'step/start', { turn: 1, step: 2 }), missing, end(6)];
  for (const restored of [false, true]) {
    const cost = replay(partial, restored).summary().cost;
    assert.deepEqual(cost.totals, [{ currency: 'USD', nanos: 123 }]);
    assert.deepEqual(cost.callCoverage, { accountedCalls: 1, unaccountedCalls: 1 });
  }
});

test('same-step overflow recovery preserves priced calls and does not price the failed attempt', () => {
  const failed = settlement(6, 2, 0, true);
  delete failed.event.data.accounting;
  failed.event.data.stream = [{ type: 'chunk', chunk: { type: 'finish', reason: {
    kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' },
  } } }];
  const recovered = settlement(10, 2, 456);
  delete recovered.event.data.accounting;
  recovered.event.data.stream = [{ type: 'chunk', chunk: { type: 'usage', usage, accounting: accounting(456) } }];
  const entries = [...start(), settlement(3, 1, 123), record(4, 'step/end', { turn: 1, step: 1 }),
    record(5, 'step/start', { turn: 1, step: 2 }), failed, record(7, 'compaction/prune', {}),
    record(8, 'compaction/end', {}), record(9, 'request/header', { header: { config: { provider: 'tensorx', model: 'synthetic-model' } } }),
    recovered, record(11, 'step/end', { turn: 1, step: 2 }), end(12)];
  for (const restored of [false, true]) {
    const cost = replay(entries, restored).summary().cost;
    assert.deepEqual(cost.totals, [{ currency: 'USD', nanos: 579 }]);
    assert.deepEqual(cost.callCoverage, { accountedCalls: 2, unaccountedCalls: 1 });
  }
});

test('conflicting or duplicate evidence cannot turn into a plausible partial amount', () => {
  const entries = [...start(), settlement(3, 1, 123), record(4, 'step/start', { turn: 1, step: 2 })];
  const conflict = settlement(5, 2, 400);
  conflict.event.data.accounting = accounting(401);
  const duplicate = settlement(5, 2, 400);
  duplicate.event.data.stream.push({ type: 'chunk', chunk: { type: 'finish', accounting: accounting(400) } });
  const invalidAttempt = settlement(5, 2, 400, true);
  invalidAttempt.event.data.accounting.scope = 'turn';
  invalidAttempt.event.data.stream = [];
  for (const entry of [conflict, duplicate, invalidAttempt]) {
    assert.equal(replay([...entries, entry, end(6)], true).summary().cost, undefined);
  }
});

test('DSH modelCost projection retains estimated classification and coverage independently of loaded history', () => {
  // A supplied authoritative projection can cover turns outside the loaded window.
  // parseCostSummary is the same public boundary used by DshClient.sessionCost.
  const projection = {
    totals: [{ currency: 'USD', nanos: 900 }],
    coverage: { accountedTurns: 3, unaccountedTurns: 1 },
    breakdown: [{ kind: 'estimated', currency: 'USD', nanos: 900, calls: 4 }],
  };
  assert.deepEqual(parseCostSummary(structuredClone(projection)), projection);
});
