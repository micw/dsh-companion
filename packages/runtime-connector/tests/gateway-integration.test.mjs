import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createGateway } from '../../../apps/gateway/dist/gateway.mjs';
import { createAdapter } from '../lib/adapter.mjs';
import { startConnector, connectorConfig } from '../src/transport.mjs';

test('gateway and actual connector adapter preserve session identity, replay, send, stop and approvals', { timeout: 10_000 }, async () => {
  const token = 'k'.repeat(32);
  const gateway = createGateway({ token, port: 0, host: '127.0.0.1', publicUrl: 'http://localhost:8080/dsh' });
  await gateway.listen();
  const url = `http://127.0.0.1:${gateway.server.address().port}/dsh`;
  const called = []; let chatDisposed = 0;
  const connector = startConnector(connectorConfig({ gatewayUrl: url, token, runtimeId: 'fixture', name: 'Fixture' }), async emit => createAdapter({
    origin: 'http://127.0.0.1:1', cookie: 'fixture', clientModule: '/fixture', emit,
  }, {
    browser: async () => ({ snapshot: () => ({ sessions: [{ sessionId: 'session-fixture', title: 'Existing Session', running: false }] }),
      refresh: async () => {}, dispose: async () => {} }),
    chat: async (_options, id, sink) => {
      assert.equal(id, 'session-fixture');
      sink.sessionCreated(id); sink.reset(); sink.history('user', 'Existing question'); sink.history('assistant', 'Existing answer');
      sink.process({ type: 'approval-pending', turn: 1, token: 'one-time', toolName: 'edit', state: 'answerable' });
      return {
        prompt: async (text, requestId) => { called.push(['prompt', text, requestId]); sink.userCommitted({ requestId, text }); },
        cancel: async () => { called.push(['stop']); }, loadOlder: async () => {},
        answerApproval: (value, outcome) => { called.push(['approval', value, outcome]); return value === 'one-time'; },
        dispose: () => { chatDisposed++; },
      };
    },
  }));
  let browser;
  try {
    const login = await fetch(url + '/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080', 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0];
    browser = new WebSocket(url.replace('http:', 'ws:') + '/client', { headers: { Origin: 'http://localhost:8080', Cookie: cookie } });
    const frames = []; const waiters = [];
    browser.on('message', data => { const frame = JSON.parse(data.toString()); frames.push(frame); for (const waiter of [...waiters]) if (waiter.match(frame)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(frame); } });
    const wait = match => { const known = frames.find(match); return known ? Promise.resolve(known) : new Promise(resolve => waiters.push({ match, resolve })); };
    await once(browser, 'open');
    await wait(frame => frame.type === 'runtimes' && frame.runtimes.some(runtime => runtime.runtimeId === 'fixture'));
    let sequence = 0;
    const request = async (operation, payload) => { const id = `request-${++sequence}`; browser.send(JSON.stringify({ type: 'request', id, runtimeId: 'fixture', operation, payload })); return wait(frame => frame.type === 'response' && frame.id === id); };
    const list = await request('sessions.list', {}); assert.equal(list.result.sessions[0].title, 'Existing Session');
    const attach = await request('session.attach', { sessionId: 'session-fixture', channelId: 'channel' }); assert.equal(attach.ok, true);
    assert.ok(frames.some(frame => frame.type === 'event' && frame.event.type === 'history' && frame.event.args[1] === 'Existing answer'));
    assert.equal((await request('session.send', { channelId: 'channel', text: 'Follow up' })).ok, true);
    assert.equal((await request('session.stop', { channelId: 'channel' })).ok, true);
    assert.equal((await request('session.approval', { channelId: 'channel', token: 'stale', outcome: 'allowed-once' })).result.accepted, false);
    assert.equal((await request('session.approval', { channelId: 'channel', token: 'one-time', outcome: 'rejected' })).result.accepted, true);
    assert.equal((await request('runtime.shutdown', {})).ok, false);
    assert.equal(called.filter(call => call[0] === 'prompt').length, 1);
    assert.equal((await request('session.detach', { channelId: 'channel' })).ok, true);
    assert.equal(chatDisposed, 1);
  } finally { browser?.terminate(); await connector.stop(); await gateway.close(); }
});
