import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter, type AdapterClients } from '../src/adapter.ts';
import { parseInboxQueue, parseModelCatalog, parseSessionListSnapshot } from '../../../vscode/src/dshClient.ts';

function fixture(executeGoalCommand?: (line: string) => Promise<{kind: 'success' | 'error'; text?: string}>) {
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
      return { ...(executeGoalCommand ? { executeGoalCommand } : {}),
        prompt: async (text, requestId) => { calls.push({ text, requestId }); },
        cancel: async () => { calls.push('cancel'); }, loadOlder: async () => { calls.push('older'); },
        selectModel: async selection => { calls.push(selection); },
        answerApproval: token => token === 'live', dispose: () => { disposed++; } };
    },
  };
  const adapter = createAdapter({ origin: 'http://127.0.0.1:1', cookie: 'private', clientModule: '/unused',
    emit: (clientId, channelId, event) => events.push({ clientId, channelId, event }) }, constructors);
  return { adapter, events, calls, disposed: () => disposed };
}

test('/goal requires explicit command mode, matching text and an attached capable client', async () => {
  const commands: string[] = [];
  const f = fixture(async line => {
    commands.push(line);
    if (line === '/goal bad') return { kind: 'error', text: 'Rejected' };
    if (line === '/goal malformed') return { kind: 'success', text: 42 as unknown as string };
    return { kind: 'success', text: 'Done', privateField: true };
  });
  const send = (text: string, mode?: string) => f.adapter.execute('a', 'session.send', {
    channelId: 'c', text, ...(mode ? { mode } : {}),
  });
  await f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  assert.equal((f.events.at(-1) as any).event.args[0].goalCommand, true);
  for (const mode of [undefined, 'steer', 'queue']) await assert.rejects(send('  /goal clear ', mode), /explicit/);
  for (const text of ['/goals', '/goal\u00a0x', '/Goal', '/other']) {
    await assert.rejects(send(text, 'goal'), /explicit/);
    await send(text);
  }
  assert.equal(f.calls.length, 5);
  for (const line of ['/goal', '/goal\tpause', '/goal\nresume', '/goal\redit', '/goal x']) {
    assert.deepEqual(await send(`  ${line} `, 'goal'), { kind: 'success', text: 'Done' });
  }
  assert.deepEqual(commands, ['/goal', '/goal\tpause', '/goal\nresume', '/goal\redit', '/goal x']);
  assert.deepEqual(await send('/goal bad', 'goal'), { kind: 'error', text: 'Rejected' });
  await assert.rejects(send('/goal malformed', 'goal'), /Invalid/);
  assert.equal(f.calls.length, 5);
  await f.adapter.dispose();
  const legacy = fixture();
  await legacy.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  assert.equal((legacy.events.at(-1) as any).event.args[0].goalCommand, false);
  await assert.rejects(legacy.adapter.execute('a', 'session.send', { channelId: 'c', text: '/goal', mode: 'goal' }), /unsupported/);
  assert.deepEqual(legacy.calls, ['s1']);
  await legacy.adapter.dispose();
});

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

function searchFixture(search: NonNullable<Awaited<ReturnType<AdapterClients['browser']>>['search']>) {
  const snapshot = Object.freeze({ phase: 'ready', sessions: [{ sessionId: 's1' }] });
  let refreshes = 0;
  const adapter = createAdapter({ origin: 'unused', cookie: 'unused', clientModule: 'unused',
    emit: () => assert.fail('Search must not emit events') }, {
    browser: async () => ({ snapshot: () => snapshot, search, refresh: async () => { refreshes++; }, dispose: async () => {} }),
    chat: async () => assert.fail('Search must not attach a session'),
  });
  return { adapter, snapshot, refreshes: () => refreshes };
}

test('session search advertises support without mutating the list and projects only bounded match fields', async () => {
  const hit = { sessionId: 's1', snippet: 'a'.repeat(480), titleMatch: true };
  const query = 'q'.repeat(500);
  const f = searchFixture(async (text, workspace, signal) => {
    assert.equal(text, query);
    assert.equal(workspace, undefined);
    assert.equal(signal.aborted, false);
    return { items: [{ ...hit, seq: 4, cwd: '/private', title: 'private' }], hasMore: false, indexing: true, extra: 1 };
  });
  assert.deepEqual(await f.adapter.execute('a', 'sessions.list', {}), { ...f.snapshot, sessionSearch: true });
  assert.deepEqual(await f.adapter.execute('a', 'sessions.search', { query }), { items: [hit], hasMore: false, indexing: true });
  assert.equal(f.refreshes(), 1);
  await f.adapter.dispose();
  const legacy = fixture();
  await assert.rejects(legacy.adapter.execute('a', 'sessions.search', { query }), /unsupported/);
  assert.deepEqual(legacy.calls, []);
  await legacy.adapter.dispose();
});

test('session search rejects malformed requests before invoking DSH and fails closed on invalid hits', async () => {
  let calls = 0;
  let result: unknown;
  const f = searchFixture(async () => { calls++; return result; });
  const search = (value: unknown) => f.adapter.execute('a', 'sessions.search', value);
  for (const payload of [null, [], {}, { query: 1 }, { query: '' }, { query: '  ' }, { query: 'x\0' },
    { query: 'x'.repeat(501) }, { query: 'x', workspace: [] }, { query: 'x', channelId: 'c' }]) {
    await assert.rejects(search(payload), /Invalid|Unexpected/);
  }
  assert.equal(calls, 0);
  const hit = { sessionId: 's1', snippet: '', titleMatch: false };
  const page = { items: [hit], hasMore: true, indexing: false };
  for (result of [null, { ...page, hasMore: 1 }, { ...page, indexing: null }, { ...page, items: {} },
    { ...page, items: Array(41).fill(hit) }, { ...page, items: [{ ...hit, snippet: 'x'.repeat(481) }] },
    { ...page, items: [{ ...hit, titleMatch: 'false' }] }, { ...page, items: [{ ...hit, sessionId: '' }] }]) {
    await assert.rejects(search({ query: 'x' }), /Invalid/);
  }
  await f.adapter.dispose();
});

test('session search cancels only obsolete client work and suppresses late replies after teardown', async () => {
  const pending = new Map<string, { signal: AbortSignal; finish: () => void }>();
  const f = searchFixture(async (query, _, signal) => {
    await new Promise<void>(finish => pending.set(query, { signal, finish }));
    return { items: [], hasMore: false, indexing: false };
  });
  const search = (id: string, query: string) => f.adapter.execute(id, 'sessions.search', { query });
  const skipped = assert.rejects(search('a', 'skipped'), { name: 'AbortError' });
  const first = search('a', 'first');
  const other = search('b', 'other');
  await skipped;
  assert.equal(pending.has('skipped'), false);
  const next = search('a', 'next');
  assert.equal(pending.get('first')!.signal.aborted, true);
  pending.get('first')!.finish();
  await assert.rejects(first, { name: 'AbortError' });
  f.adapter.closeClient('a');
  assert.equal(pending.get('next')!.signal.aborted, true);
  assert.equal(pending.get('other')!.signal.aborted, false);
  pending.get('next')!.finish();
  await assert.rejects(next, { name: 'AbortError' });
  await f.adapter.dispose();
  assert.equal(pending.get('other')!.signal.aborted, true);
  pending.get('other')!.finish();
  await assert.rejects(other, { name: 'AbortError' });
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
  const selecting = adapter.execute('a', 'session.model.select', { channelId: 'c', provider: 'p', model: 'm' });
  await Promise.resolve();
  adapter.closeClient('a');
  resolve({ prompt: async () => {}, cancel: async () => {}, loadOlder: async () => {}, selectModel: async () => {},
    answerApproval: () => false, dispose: () => { disposed++; } });
  await assert.rejects(attaching, /closed/);
  await assert.rejects(selecting, /closed/);
  assert.deepEqual(events, []);
  assert.equal(disposed, 1);
  await adapter.dispose();
});

test('model selection validates the narrow operation and forwards only selection fields', async () => {
  const f = fixture();
  await f.adapter.execute('a', 'session.attach', { sessionId: 's1', channelId: 'c' });
  const base = { channelId: 'c', provider: 'provider', model: 'model' };
  const select = (payload: unknown) => f.adapter.execute('a', 'session.model.select', payload);
  assert.deepEqual(await select(base), { accepted: true });
  assert.deepEqual(await select({ ...base, reasoningEffort: 'high' }), { accepted: true });
  assert.deepEqual(f.calls.slice(-2), [{ provider: 'provider', model: 'model' },
    { provider: 'provider', model: 'model', reasoningEffort: 'high' }]);
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    for (const value of ['', ' ', 'x'.repeat(257), 'x\n', 'x\u0000', 'x\u200b', 1, null, undefined]) {
      await assert.rejects(select({ ...base, [key]: value }), /Invalid/);
    }
  }
  for (const extra of ['cookie', 'credentials', 'method', 'params', 'sessionId']) {
    await assert.rejects(select({ ...base, [extra]: 'private' }), /Unexpected/);
  }
  for (const reasoningEffort of ['none', 'low', 'medium', 'high', 'xhigh']) {
    assert.deepEqual(await select({ ...base, reasoningEffort }), { accepted: true });
    assert.deepEqual(f.calls.at(-1), { provider: 'provider', model: 'model', reasoningEffort });
  }
  await assert.rejects(f.adapter.execute('a', 'session.model.rpc', base), /Unsupported/);
  await assert.rejects(f.adapter.execute('b', 'session.model.select', base), /not attached/);
  assert.equal(JSON.stringify(f.events).includes('private'), false);
  await f.adapter.execute('a', 'session.detach', { channelId: 'c' });
  await assert.rejects(select(base), /not attached/);
  await f.adapter.dispose();
  await assert.rejects(select(base), /disposed/);
});

test('connector forwards rc4 root projections and late catalog metadata without relabeling agent messages', async () => {
  const row = { displayTitle: 'Chat', running: false, blank: false, updatedAt: 42 };
  const list = { phase: 'ready', ids: ['side', 'rewound'], byId: {
    side: { ...row, id: 'side', origin: 'side', parentId: 'rewound' },
    rewound: { ...row, id: 'rewound', origin: 'rewind', completed: true },
  } };
  const f = modelFixture(true, () => parseSessionListSnapshot(list));
  assert.deepEqual(await f.adapter.execute('a', 'sessions.list', {}), { phase: 'ready', sessions: [
    { sessionId: 'rewound', title: 'Chat', running: false, blank: false, updatedAt: 42, completed: true },
  ] });
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 'rewound' });
  const model = { id: 'm', name: 'Model', context: { contextWindow: 8192 },
    options: [{ id: 'speed', name: 'Speed', defaultValue: 'fast', values: [{ id: 'fast', name: 'Fast' }] }],
    optionSelections: [{ model: 'm', values: { speed: 'fast' }, context: { contextWindow: 4096 } }] };
  const catalog = { default: { provider: 'p', model: 'm' }, routableProviders: ['p'],
    groups: [{ id: 'p', name: 'Provider', models: [model] }], failures: [] };
  f.sink().modelCatalog(parseModelCatalog(catalog));
  assert.deepEqual(f.events.at(-1), { type: 'modelCatalog', args: [catalog] });
  const queue = parseInboxQueue({ 'next-turn': [], 'next-step': [{ id: 'msg',
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other' },
    content: [{ type: 'text', text: 'Result' }] }] }, true, new Map());
  assert.equal(queue[0].contextLabel, 'Agent message');
  f.sink().queue(queue);
  assert.deepEqual(f.events.at(-1), { type: 'queue', args: [queue] });
  await f.adapter.dispose();
});

function modelFixture(supported = true, snapshot?: () => unknown) {
  let sink!: Parameters<AdapterClients['chat']>[2];
  let complete!: () => void;
  let failure: Error | undefined;
  let invoked = 0;
  const events: { type: string; args: unknown[] }[] = [];
  const adapter = createAdapter({ origin: 'unused', cookie: 'secret', clientModule: 'unused',
    emit: (_client, _channel, event) => events.push(event) }, {
    browser: async () => ({ snapshot: snapshot ?? (() => { throw new Error('unused'); }),
      refresh: async () => {}, dispose: async () => {} }),
    chat: async (_options, _session, output) => {
      sink = output;
      sink.reset();
      sink.modelCatalog({ default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] });
      const chat = { prompt: async () => {}, cancel: async () => {}, loadOlder: async () => {},
        answerApproval: () => false, dispose: () => {},
        ...(supported ? { selectModel: async () => {
          invoked++;
          if (failure) throw failure;
          await new Promise<void>(resolve => { complete = resolve; });
        } } : {}) };
      return chat as Awaited<ReturnType<AdapterClients['chat']>>;
    },
  });
  return { adapter, events, sink: () => sink, complete: () => complete(), invoked: () => invoked,
    fail: (error: Error) => { failure = error; } };
}

test('capability follows replay before attach acknowledgement; selection waits without optimistic projection', async () => {
  const f = modelFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's1' });
  assert.deepEqual(f.events.map(event => event.type), ['reset', 'modelCatalog', 'remoteCapabilities']);
  assert.deepEqual(f.events[2].args, [{ goalCommand: false, modelSelection: true, queue: false, steering: false, stopClearsQueue: false }]);
  let settled = false;
  const selecting = f.adapter.execute('a', 'session.model.select', { channelId: 'c', provider: 'p', model: 'm' })
    .then(result => { settled = true; return result; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.invoked(), 1);
  assert.equal(settled, false);
  assert.equal(f.events.length, 3);
  f.complete();
  assert.deepEqual(await selecting, { accepted: true });
  assert.equal(f.events.length, 3);
  await f.adapter.dispose();
});

test('running and compaction block selection; disabled model backend errors propagate without replay', async () => {
  const f = modelFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's1' });
  const select = () => f.adapter.execute('a', 'session.model.select', { channelId: 'c', provider: 'p', model: 'disabled' });
  f.sink().running(true);
  await assert.rejects(select(), /running or compacting/);
  f.sink().running(false);
  f.sink().compacting(true);
  await assert.rejects(select(), /running or compacting/);
  assert.equal(f.invoked(), 0);
  f.sink().compacting(false);
  const before = f.events.length;
  const failure = new Error('Selected model is not routable');
  f.fail(failure);
  await assert.rejects(select(), error => error === failure);
  assert.equal(f.invoked(), 1);
  assert.equal(f.events.length, before);
  f.adapter.closeClient('a');
  await assert.rejects(select(), /closed/);
  assert.equal(f.invoked(), 1);
  await f.adapter.dispose();
});

test('older chats advertise disabled capabilities and reject selection without invocation', async () => {
  const f = modelFixture(false);
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's1' });
  assert.deepEqual(f.events.map(event => event.type), ['reset', 'modelCatalog', 'remoteCapabilities']);
  await assert.rejects(f.adapter.execute('a', 'session.model.select', {
    channelId: 'c', provider: 'p', model: 'm' }), /unsupported by this runtime/);
  assert.equal(f.invoked(), 0);
  await f.adapter.dispose();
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
  const selecting = adapter.execute('a', 'session.model.select', { channelId: 'c', provider: 'p', model: 'm' });
  await Promise.resolve();
  await adapter.dispose();
  resolve({ prompt: async () => { prompts++; }, cancel: async () => {}, loadOlder: async () => {},
    selectModel: async () => { prompts++; },
    answerApproval: () => false, dispose: () => { releases++; } });
  await assert.rejects(attachment, /closed/);
  await assert.rejects(sending, /disposed/);
  await assert.rejects(selecting, /disposed/);
  assert.equal(releases, 1);
  assert.equal(prompts, 0);
});

function queueFixture(partial = false) {
  let sink!: Parameters<AdapterClients['chat']>[2];
  const calls: unknown[] = [];
  const events: { type: string; args: unknown[] }[] = [];
  const item = { id: 'q', requestId: 'r', sourceKind: 'user' as const, text: 'draft', textOnly: true,
    images: [], takeBackAvailable: true, placement: 'queued' as const };
  let stopResult = { removed: [item], failed: 0, cancelFailed: false };
  let failure: Error | undefined;
  let finish!: () => void;
  const adapter = createAdapter({ origin: 'unused', cookie: 'private', clientModule: 'unused',
    emit: (_client, _channel, event) => events.push(event) }, {
    browser: async () => { throw new Error('unused'); },
    chat: async (_options, _session, output) => {
      sink = output;
      sink.queue([item]);
      return { prompt: async (text, requestId, mode) => { calls.push({ text, requestId, mode }); },
        cancel: async () => { calls.push('cancel'); }, loadOlder: async () => {},
        selectModel: async () => {}, answerApproval: () => false, dispose: () => {},
        removeQueued: async (id, takeBack) => {
          calls.push({ id, takeBack });
          if (failure) throw failure;
          return { ...item, restoredImages: [{ data: 'SECRET_BASE64' }], secret: 'PRIVATE' };
        },
        steerQueued: async id => {
          calls.push({ steer: id });
          if (failure) throw failure;
          await new Promise<void>(resolve => { finish = resolve; });
        },
        ...(partial ? {} : { stopAndClearQueue: async () => { calls.push('stopAndClearQueue'); return stopResult; } }),
      };
    },
  });
  return { adapter, item, calls, events, sink: () => sink, finish: () => finish(),
    fail: (error: Error) => { failure = error; }, result: (value: typeof stopResult) => { stopResult = value; } };
}

test('queue capabilities require every method; send validates modes and forwards idle steer unchanged', async () => {
  const f = queueFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's' });
  assert.deepEqual(f.events.at(-1)?.args, [{ goalCommand: false, modelSelection: true, queue: true, steering: true, stopClearsQueue: true }]);
  const send = (mode?: unknown) => f.adapter.execute('a', 'session.send', { channelId: 'c', text: 'hello', mode });
  await f.adapter.execute('a', 'session.send', { channelId: 'c', text: 'hello' });
  assert.equal((f.calls.at(-1) as { mode: string }).mode, 'queue');
  for (const mode of [undefined, null, '', 'other', true]) await assert.rejects(send(mode), /Invalid prompt mode/);
  const idleReceipt = await send('steer') as { requestId: string };
  assert.deepEqual(f.calls.at(-1), { text: 'hello', requestId: idleReceipt.requestId, mode: 'steer' });
  f.sink().running(true);
  await send('steer');
  assert.equal((f.calls.at(-1) as { mode: string }).mode, 'steer');
  await assert.rejects(f.adapter.execute('b', 'session.queue.remove', { channelId: 'c', itemId: 'q' }), /not attached/);
  for (const operation of ['session.queue.remove', 'session.queue.steer']) {
    await assert.rejects(f.adapter.execute('a', operation, { channelId: 'c', itemId: 'q', method: 'rpc' }), /Unexpected/);
    await assert.rejects(f.adapter.execute('a', operation, { channelId: 'c', itemId: '' }), /Invalid itemId/);
  }
  await f.adapter.dispose();
  const old = queueFixture(true);
  await old.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's' });
  assert.deepEqual(old.events.at(-1)?.args, [{ goalCommand: false, modelSelection: true, queue: false, steering: false, stopClearsQueue: false }]);
  assert.deepEqual(await old.adapter.execute('a', 'session.stop', { channelId: 'c' }), {});
  assert.deepEqual(old.calls, ['cancel']);
  await old.adapter.dispose();
});

test('take-back rejects unknown and image snapshots before removal; deletion returns safe bounded metadata', async () => {
  const f = queueFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's' });
  const remove = (itemId = 'q', takeBack: unknown = true) =>
    f.adapter.execute('a', 'session.queue.remove', { channelId: 'c', itemId, takeBack });
  await assert.rejects(remove('unknown'), /known queued/);
  await assert.rejects(remove('q', 'true'), /Invalid takeBack/);
  f.sink().queue([{ ...f.item, text: '', textOnly: false, images: [{ attachmentId: 'img',
    mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'label' }] }]);
  await assert.rejects(remove(), /without images/);
  assert.deepEqual(f.calls, []);
  await remove('q', false);
  assert.deepEqual(f.calls, [{ id: 'q', takeBack: false }]);
  f.sink().queue([f.item]);
  const result = await remove();
  assert.deepEqual(result, f.item);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  f.sink().reset();
  await assert.rejects(remove(), /known queued/);
  f.sink().queue([f.item]);
  const failure = new Error('Only last user item is eligible');
  f.fail(failure);
  await assert.rejects(remove(), error => error === failure);
  await f.adapter.dispose();
});

test('queue steer awaits backend and propagates eligibility failures without optimistic updates', async () => {
  const f = queueFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's' });
  const steer = () => f.adapter.execute('a', 'session.queue.steer', { channelId: 'c', itemId: 'q' });
  await assert.rejects(steer(), /running session/);
  f.sink().running(true);
  let settled = false;
  const pending = steer().then(value => { settled = true; return value; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, false);
  const before = f.events.length;
  f.finish();
  assert.deepEqual(await pending, { accepted: true });
  assert.equal(f.events.length, before);
  const failure = new Error('Queued item is no longer pending');
  f.fail(failure);
  await assert.rejects(steer(), error => error === failure);
  await f.adapter.execute('a', 'session.detach', { channelId: 'c' });
  await assert.rejects(steer(), /not attached/);
  await f.adapter.dispose();
});

test('stop delegates one snapshot clear, preserves partial cancellation failure and never retries or clears on send', async () => {
  const f = queueFixture();
  await f.adapter.execute('a', 'session.attach', { channelId: 'c', sessionId: 's' });
  f.result({ removed: [f.item], failed: 2, cancelFailed: true });
  // A newer sink projection is not a replacement clear list: DshClient owns the Stop-time snapshot.
  f.sink().queue([{ ...f.item, id: 'new-arrival' }]);
  const before = f.events.length;
  assert.deepEqual(await f.adapter.execute('a', 'session.stop', { channelId: 'c' }),
    { removed: [f.item], failed: 2, cancelFailed: true });
  assert.deepEqual(f.calls, ['stopAndClearQueue']);
  assert.equal(f.events.length, before);
  await f.adapter.execute('a', 'session.send', { channelId: 'c', text: 'next' });
  assert.equal(f.calls.length, 2);
  assert.equal((f.calls[1] as unknown as { mode: string }).mode, 'queue');
  await f.adapter.dispose();
});
