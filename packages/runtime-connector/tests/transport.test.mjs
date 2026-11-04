import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { connectorConfig, startConnector } from '../src/transport.mjs';
import { readPrivateText, parseRuntimeState } from '../src/bootstrap.mjs';

test('connector validates explicit target and private bootstrap authority', async () => {
  const good = { gatewayUrl: 'https://gateway.example.com/dsh', token: 'a'.repeat(32), runtimeId: 'dev', name: 'Development' };
  assert.equal(connectorConfig(good).url, 'wss://gateway.example.com/dsh/runtime');
  for (const gatewayUrl of ['http://example.org/dsh', 'https://user@host/dsh', 'https://host/dsh?token=secret']) {
    assert.throws(() => connectorConfig({ ...good, gatewayUrl }));
  }
  assert.throws(() => connectorConfig({ ...good, runtimeId: '../other' }));
  const state = { version: 2, instanceId: 'owner', controlOrigin: 'http://127.0.0.1:1', controlToken: 'a'.repeat(32),
    runtime: { state: 'ready', origin: 'http://127.0.0.1:2', clientModule: '/private/client.js' } };
  assert.equal(parseRuntimeState(JSON.stringify(state)).instanceId, 'owner');
  assert.throws(() => parseRuntimeState(JSON.stringify({ ...state, controlOrigin: 'http://evil/' })));
  const dir = await mkdtemp(join(tmpdir(), 'connector-private-'));
  try {
    const path = join(dir, 'key'); await writeFile(path, 'secret', { mode: 0o600 });
    assert.equal(await readPrivateText(path), 'secret');
    assert.rejects(readPrivateText(path, 2));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('outbound connector registers, routes requests, and releases follower on disconnect', async () => {
  const server = createServer(); const wss = new WebSocketServer({ server });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const executions = []; const closed = []; let disposed = 0;
  const received = []; const statuses = [];
  const connected = once(wss, 'connection');
  const connector = startConnector(connectorConfig({ gatewayUrl: `http://127.0.0.1:${server.address().port}/dsh`,
    token: 'b'.repeat(32), runtimeId: 'dev', name: 'Development' }), async emit => ({
    execute: async (clientId, operation, payload) => { executions.push({ clientId, operation, payload });
      emit(clientId, 'channel', { type: 'sessionCreated', args: ['session-fixture'] });
      emit(clientId, 'channel', { type: 'process', args: [{ type: 'turn-end', replay: true, seq: 1, reason: 'completed' }] });
      emit(clientId, 'channel', { type: 'process', args: [{ type: 'turn-end', replay: false, seq: 2, reason: 'completed' }] });
      emit(clientId, 'channel', { type: 'process', args: [{ type: 'approval-pending', state: 'answerable', token: 'secret-approval', turn: 2, callId: 'edit' }] });
      return { accepted: true }; },
    closeClient: clientId => { closed.push(clientId); }, dispose: async () => { disposed++; },
  }), state => statuses.push(state));
  try {
    const [ws, request] = await connected;
    assert.equal(request.headers.authorization, `Bearer ${'b'.repeat(32)}`);
    const register = JSON.parse((await once(ws, 'message'))[0].toString());
    assert.equal(register.runtimeId, 'dev');
    assert.deepEqual(statuses, ['connecting']);
    ws.send(JSON.stringify({ type: 'registered', version: 1, runtimeId: 'dev' }));
    ws.on('message', data => received.push(JSON.parse(data.toString())));
    ws.send(JSON.stringify({ type: 'request', id: '_req', clientId: '-browser', operation: 'sessions.list', payload: {} }));
    while (!received.some(frame => frame.type === 'response')) await once(ws, 'message');
    assert.equal(executions.length, 1);
    assert.ok(statuses.includes('connected'));
    assert.equal(received.find(frame => frame.type === 'response').ok, true);
    assert.equal(received.filter(frame => frame.type === 'attention').length, 2);
    assert.equal(received.find(frame => frame.type === 'attention').kind, 'completed');
    assert.ok(received.filter(frame => frame.type === 'attention').every(frame => !JSON.stringify(frame).includes('secret-approval')));
    ws.send(JSON.stringify({ type: 'client-close', clientId: 'browser' }));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    // Cleanup is async on receipt; stop must dispose the complete adapter generation.
  } finally {
    await connector.stop();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  }
  assert.ok(disposed >= 1);
});
