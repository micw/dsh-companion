import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient } from '../vscode/out/dshClient.js';

const catalog = { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] };

for (const status of ['idle', 'loading', 'ready', 'error']) {
  test(`history paging delegates default consumption to SDK (${status})`, async () => {
    const calls = [];
    const session = {
      getSnapshot: () => ({ openState: 'open', historyLoadStatus: status }),
      async loadOlder(...args) { calls.push(args); },
    };
    const canonical = { binding: { session }, graph: { connection: { state: {
      getSnapshot: () => 'connected', subscribe: () => () => {},
    } } }, disposers: [], requestAliases: new Map() };
    const client = new DshClient(undefined, { status() {} }, catalog, canonical);
    await client.loadOlder();
    assert.deepEqual(calls, [[]]);
  });
}

test('history page failure remains observable to the caller without a second paging state', async () => {
  const error = new Error('page unavailable');
  const canonical = { binding: { session: { getSnapshot: () => ({ openState: 'open' }), async loadOlder() { throw error; } } }, graph: { connection: { state: {
    getSnapshot: () => 'connected', subscribe: () => () => {},
  } } }, disposers: [], requestAliases: new Map() };
  const client = new DshClient(undefined, { status() {} }, catalog, canonical);
  await assert.rejects(client.loadOlder(), value => value === error);
});
