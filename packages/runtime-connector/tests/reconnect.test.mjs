import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { connectorConfig, startConnector } from '../src/transport.mjs';

test('a runtime connector waits for a gateway that starts later and only acknowledges registration as connected', { timeout: 6000 }, async () => {
  const reserve = createServer(); await new Promise(done => reserve.listen(0, '127.0.0.1', done));
  const port = reserve.address().port; await new Promise(done => reserve.close(done));
  const server = createServer(); const wss = new WebSocketServer({ server });
  const statuses = []; let resolveRetry; let resolveConnected;
  const retry = new Promise(done => { resolveRetry = done; }); const connected = new Promise(done => { resolveConnected = done; });
  const connector = startConnector(connectorConfig({ gatewayUrl: `http://127.0.0.1:${port}/dsh`, token: 't'.repeat(32), runtimeId: 'late', name: 'Late gateway' }), async () => ({ execute: async () => {}, closeClient: () => {}, dispose: async () => {} }), state => {
    statuses.push(state); if (state === 'retrying') resolveRetry(); if (state === 'connected') resolveConnected();
  });
  try {
    await retry;
    assert.equal(statuses.includes('connected'), false);
    wss.on('connection', ws => ws.on('message', data => { const frame = JSON.parse(data.toString()); if (frame.type === 'register') ws.send(JSON.stringify({ type: 'registered', version: 1, runtimeId: 'late' })); }));
    await new Promise(done => server.listen(port, '127.0.0.1', done));
    await connected;
    assert.deepEqual(statuses.slice(0, 2), ['connecting', 'retrying']);
  } finally {
    await connector.stop(); for (const ws of wss.clients) ws.terminate();
    await new Promise(done => wss.close(done)); if (server.listening) await new Promise(done => server.close(done));
  }
});
