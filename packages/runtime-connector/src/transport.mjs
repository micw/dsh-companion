import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const MAX_BYTES = 1_048_576;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Validates an explicit remote target. Plain HTTP is limited to loopback development. */
export function connectorConfig(value) {
  const url = new URL(value.gatewayUrl);
  if (url.username || url.password || url.search || url.hash
    || !['https:', 'http:'].includes(url.protocol)
    || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Invalid remote gateway URL');
  }
  if (!RUNTIME_ID.test(value.runtimeId) || typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 120
    || /[\r\n]/.test(value.name) || typeof value.token !== 'string' || value.token.length < 32
    || value.token.length > 512 || /\s/.test(value.token)) throw new Error('Invalid connector identity or token');
  url.pathname = `${url.pathname.replace(/\/$/, '')}/runtime`;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return { url: url.href, token: value.token, runtimeId: value.runtimeId, name: value.name };
}

/** Runs one outbound channel; adapter state is discarded on transport generation replacement. */
export function startConnector(config, createAdapter, onStatus = () => {}) {
  const status = state => { try { onStatus(state); } catch { /* Observers cannot interrupt transport cleanup. */ } };
  let stopped = false;
  let socket;
  let retry;
  let heartbeat;
  let generation;
  let attempt = 0;
  const connect = () => {
    if (stopped) return;
    status('connecting');
    const ws = new WebSocket(config.url, { headers: { authorization: `Bearer ${config.token}` }, maxPayload: MAX_BYTES,
      handshakeTimeout: 10_000, perMessageDeflate: false });
    socket = ws;
    const owned = { id: randomUUID(), adapter: undefined, active: true, inFlight: new Set(), pending: 0, closedClients: 0 };
    generation = owned;
    const send = (frame) => {
      if (!owned.active || ws.readyState !== WebSocket.OPEN) return;
      const text = JSON.stringify(frame);
      if (Buffer.byteLength(text) > MAX_BYTES || ws.bufferedAmount > MAX_BYTES * 2) { ws.terminate(); return; }
      ws.send(text);
    };
    const channelSessions = new Map();
    const adapterReady = createAdapter((clientId, channelId, event) => {
      send({ type: 'event', clientId, channelId, event });
      const key = `${clientId}:${channelId}`;
      if (event.type === 'sessionCreated' && typeof event.args?.[0] === 'string') channelSessions.set(key, event.args[0]);
      const sessionId = channelSessions.get(key);
      const processEvent = event.type === 'process' ? event.args?.[0] : undefined;
      if (!sessionId || !processEvent || typeof processEvent !== 'object') return;
      if (processEvent.type === 'turn-end' && processEvent.replay === false && Number.isSafeInteger(processEvent.seq)) {
        send({ type: 'attention', eventId: createHash('sha256').update(`end:${sessionId}:${processEvent.seq}`).digest('hex'),
          sessionId, kind: processEvent.reason === 'error' ? 'failed' : 'completed' });
      } else if (processEvent.type === 'approval-pending' && processEvent.state === 'answerable'
        && typeof processEvent.token === 'string') {
        // The ephemeral approval token is not exported into notification payloads.
        send({ type: 'attention', eventId: createHash('sha256').update(`approval:${sessionId}:${processEvent.turn}:${processEvent.callId ?? 'tool'}`).digest('hex'),
          sessionId, kind: 'approval-required' });
      }
    });
    void adapterReady.then(adapter => {
      owned.adapter = adapter;
      if (!owned.active) return adapter.dispose();
    }).catch(() => ws.terminate());
    let lastActivity = Date.now();
    ws.on('pong', () => { lastActivity = Date.now(); });
    ws.on('open', () => {
      send({ type: 'register', version: 1, runtimeId: config.runtimeId, name: config.name });
      heartbeat = setInterval(() => {
        if (Date.now() - lastActivity > 65_000) ws.terminate();
        else if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 20_000);
      heartbeat.unref();
    });
    ws.on('message', (bytes, binary) => {
      lastActivity = Date.now();
      let frame;
      try { if (binary) throw new Error(); frame = JSON.parse(bytes.toString()); }
      catch { ws.close(1008, 'Invalid frame'); return; }
      if (!frame || typeof frame !== 'object') { ws.close(1008, 'Invalid frame'); return; }
      if (frame.type === 'registered') {
        if (frame.version !== 1 || frame.runtimeId !== config.runtimeId) { ws.close(1008, 'Invalid registration'); return; }
        attempt = 0; status('connected'); return;
      }
      if (frame.type === 'client-close' && ID.test(frame.clientId)) {
        for (const key of channelSessions.keys()) if (key.startsWith(`${frame.clientId}:`)) channelSessions.delete(key);
        void adapterReady.then(adapter => adapter.closeClient(frame.clientId)).catch(() => {});
        // Bound retired-client tombstones by periodically replacing the transport generation.
        if (++owned.closedClients >= 4096) ws.terminate();
        return;
      }
      if (frame.type !== 'request' || !ID.test(frame.id) || !ID.test(frame.clientId)
        || typeof frame.operation !== 'string' || frame.operation.length > 100 || owned.pending >= 64
        || owned.inFlight.has(frame.id)) { ws.close(1008, 'Invalid request'); return; }
      owned.pending++; owned.inFlight.add(frame.id);
      void adapterReady.then(adapter => {
        if (!owned.active) throw new Error('Disconnected');
        return adapter.execute(frame.clientId, frame.operation, frame.payload);
      }).then(result => send({ type: 'response', id: frame.id, ok: true, result }))
        .catch(() => send({ type: 'response', id: frame.id, ok: false,
          error: { code: 'operation_failed', message: 'The DSH operation failed or is no longer available.' } }))
        .finally(() => { owned.pending--; owned.inFlight.delete(frame.id); });
    });
    ws.on('error', () => { /* Close handles recovery without exposing credentials or remote error text. */ });
    ws.on('close', () => {
      owned.active = false;
      if (generation !== owned) return;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      void adapterReady.then(adapter => adapter.dispose()).catch(() => {});
      if (!stopped) {
        status('retrying');
        retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5)) + Math.random() * 500);
        retry.unref();
      }
    });
  };
  connect();
  return {
    async stop() {
      stopped = true;
      clearTimeout(retry); clearInterval(heartbeat);
      if (generation) generation.active = false;
      socket?.terminate();
      await generation?.adapter?.dispose();
    },
  };
}
