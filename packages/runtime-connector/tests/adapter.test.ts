import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter, type AdapterClients } from '../src/adapter.ts';

function fixture() {
  const events: unknown[] = [];
  const calls: unknown[] = [];
  let disposed = 0;
  const constructors: AdapterClients = {
    browser: async () => ({ snapshot: () => ({ sessions: [{ sessionId: 's1' }] }),
      refresh: async () => { calls.push('refresh'); }, dispose: async () => { disposed++; } }),
    chat: async (_options, sessionId, sink) => {
      calls.push(sessionId);
      sink.reset();
      sink.history('assistant', 'Restored');
      return { prompt: async (text, requestId) => { calls.push({ text, requestId }); },
        cancel: async () => { calls.push('cancel'); }, loadOlder: async () => { calls.push('older'); },
        answerApproval: token => token === 'live', dispose: () => { disposed++; } };
    },
  };
  const adapter = createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'private', clientModule: '/unused',
    emit: (clientId, channelId, event) => events.push({ clientId, channelId, event }) }, constructors);
  return { adapter, events, calls, disposed: () => disposed };
}

test('construction is lazy; list and attached sessions use DSH facade and replay sink events', async () => {
  const f = fixture();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.adapter.execute('a', 'sessions.list', {}), { sessions: [{ sessionId: 's1' }] });
  await f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  assert.deepEqual(f.events[0], { clientId: 'a', channelId: 'c', event: { type: 'reset', args: [] } });
  const receipt = await f.adapter.execute('a', 'session.send', { channelId: 'c', text: 'Hello' });
  assert.equal(typeof (receipt as { requestId: string }).requestId, 'string');
  await f.adapter.execute('a', 'session.stop', { channelId: 'c' });
  await f.adapter.execute('a', 'session.history', { channelId: 'c' });
  assert.deepEqual(await f.adapter.execute('a', 'session.approval', {
    channelId: 'c', token: 'live', outcome: 'allowed-once' }), { accepted: true });
  assert.deepEqual(await f.adapter.execute('a', 'session.approval', {
    channelId: 'c', token: 'expired', outcome: 'rejected' }), { accepted: false });
  await f.adapter.dispose();
  assert.equal(f.disposed(), 2);
});

test('channels are client-scoped and unsupported methods or malformed payloads fail closed', async () => {
  const f = fixture();
  await f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  await assert.rejects(f.adapter.execute('b', 'session.stop', { channelId: 'c' }), /not attached/);
  await assert.rejects(f.adapter.execute('a', 'settings.update', {}), /Unsupported/);
  await assert.rejects(f.adapter.execute('a', 'session.send', { channelId: 'c', text: ' ', arbitrary: true }), /Unexpected/);
  await assert.rejects(f.adapter.execute('a', 'session.send', { channelId: 'c', text: 'x'.repeat(65537) }), /Invalid text/);
  await assert.rejects(f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' }), /already attached/);
  f.adapter.closeClient('a');
  await assert.rejects(f.adapter.execute('a', 'session.stop', { channelId: 'c' }), /closed/);
  await assert.rejects(f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'new' }), /closed/);
  await f.adapter.dispose();
  await assert.rejects(f.adapter.execute('a', 'sessions.list', {}), /disposed/);
});

test('closing a client during attach suppresses replay and releases late reference', async () => {
  let resolve!: (value: Awaited<ReturnType<AdapterClients['chat']>>) => void;
  let disposed = 0;
  const events: unknown[] = [];
  const adapter = createAdapter({ origin: 'unused', cookie: 'unused', clientModule: 'unused',
    emit: (...args) => events.push(args) }, {
    browser: async () => { throw new Error('unused'); },
    chat: async (_options, _sessionId, sink) => {
      const value = await new Promise<Awaited<ReturnType<AdapterClients['chat']>>>(yes => { resolve = yes; });
      sink.reset();
      return value;
    },
  });
  const attaching = adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's1' });
  await Promise.resolve();
  adapter.closeClient('a');
  resolve({ prompt: async () => {}, cancel: async () => {}, loadOlder: async () => {},
    answerApproval: () => false, dispose: () => { disposed++; } });
  await assert.rejects(attaching, /closed/);
  assert.deepEqual(events, []);
  assert.equal(disposed, 1);
  await adapter.dispose();
});

test('failed browser construction retries and cleanup tolerates rejection', async () => {
  let attempts = 0;
  const adapter = createAdapter({ origin: 'unused', cookie: 'unused', clientModule: 'unused', emit: () => {} }, {
    browser: async () => {
      if (++attempts === 1) throw new Error('temporarily unavailable');
      return { snapshot: () => ({ sessions: [] }), refresh: async () => {},
        dispose: async () => { throw new Error('cleanup failed'); } };
    },
    chat: async () => { throw new Error('unused'); },
  });
  await assert.rejects(adapter.execute('a', 'sessions.list', {}), /temporarily/);
  assert.deepEqual(await adapter.execute('a', 'sessions.list', {}), { sessions: [] });
  await adapter.dispose();
  const rejected = createAdapter({ origin: 'unused', cookie: 'unused', clientModule: 'unused', emit: () => {} }, {
    browser: async () => { throw new Error('unavailable'); }, chat: async () => { throw new Error('unused'); },
  });
  await assert.rejects(rejected.execute('a', 'sessions.list', {}), /unavailable/);
  await rejected.dispose();
});

test('disposal settles without awaiting a pending connection and releases late construction', async () => {
  let resolve!: (value: Awaited<ReturnType<AdapterClients['chat']>>) => void;
  let releases = 0;
  let prompts = 0;
  const adapter = createAdapter({ origin: 'unused', cookie: 'unused', clientModule: 'unused', emit: () => {} }, {
    browser: async () => { throw new Error('unused'); },
    chat: () => new Promise(yes => { resolve = yes; }),
  });
  const attachment = adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  const sending = adapter.execute('a', 'session.send', { channelId: 'c', text: 'must not send' });
  await Promise.resolve();
  await adapter.dispose();
  resolve({ prompt: async () => { prompts++; }, cancel: async () => {}, loadOlder: async () => {},
    answerApproval: () => false, dispose: () => { releases++; } });
  await assert.rejects(attachment, /closed/);
  await assert.rejects(sending, /disposed/);
  assert.equal(releases, 1);
  assert.equal(prompts, 0);
});
