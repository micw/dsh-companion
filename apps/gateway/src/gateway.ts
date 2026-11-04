import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { publicAddress, validId, type GatewayConfig } from './config.js';
export { configFromEnv } from './config.js';
import { createAttentionPublisher, validAttention } from './attention.js';
export { createAttentionPublisher, validAttention } from './attention.js';
type Json = Record<string, unknown>;
import { SessionStore } from './auth-sessions.js';
type Client = { id: string; ws: WebSocket; session: string; count: number; window: number };
type Runtime = { id: string; name: string; ws: WebSocket; clients: Set<string> };
type Pending = { client: Client; runtime: Runtime; id: string; timer: NodeJS.Timeout };
const hash = (value: string) => createHash('sha256').update(value).digest();
const nonce = () => randomBytes(32).toString('base64url');
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
export function createGateway(config: GatewayConfig) {
  if (Buffer.byteLength(config.token) < 32 || Buffer.byteLength(config.token) > 4096) throw new Error('Gateway token must contain 32 to 4096 bytes');
  for (const key of ['requestTimeoutMs', 'registrationTimeoutMs', 'heartbeatMs', 'maxPending', 'maxSessions', 'maxClients', 'maxRuntimes', 'maxBufferedBytes', 'loginLimit'] as const) {
    const value = config[key]; if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid gateway limit');
  }
  if (config.runtimeIds?.some(id => !validId(id))) throw new Error('Invalid runtime allowlist');
  const url = publicAddress(config.publicUrl ?? 'http://localhost:8080/dsh');
  const base = url.pathname === '/' ? '' : url.pathname;
  const attention = createAttentionPublisher(config.ntfy ?? {}, url.href);
  const secretHash = hash(config.token);
  const sessions = new SessionStore(config);
  const clients = new Map<string, Client>();
  const clientSessions = new WeakMap<WebSocket, string>();
  const runtimes = new Map<string, Runtime>();
  const pending = new Map<string, Pending>();
  const peers = new Set<WebSocket>();
  const alive = new WeakSet<WebSocket>();
  const attempts = new Map<string, { count: number; until: number }>();
  const limit = config.maxBufferedBytes ?? 2 * 1024 * 1024;
  const matches = (token: string) => timingSafeEqual(secretHash, hash(token));
  const send = (ws: WebSocket, message: unknown) => {
    const browserSession = clientSessions.get(ws);
    if (browserSession && (sessions.get(browserSession)?.expires ?? 0) <= Date.now()) { ws.terminate(); return false; }
    const data = JSON.stringify(message);
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount + Buffer.byteLength(data) > limit) { ws.terminate(); return false; }
    ws.send(data); return true;
  };
  const list = () => [...runtimes.values()].map(({ id, name }) => ({ runtimeId: id, name }));
  const publish = () => { for (const client of clients.values()) send(client.ws, { type: 'runtimes', runtimes: list() }); };
  const fail = (client: Client, id: string, code: string, indeterminate = false) => send(client.ws, { type: 'response', id, ok: false, error: { code, message: code === 'unavailable' ? 'Runtime unavailable' : 'Request could not be completed', indeterminate } });
  const sessionId = (req: IncomingMessage) => {
    const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith('dsh_gateway='));
    return cookies.length === 1 ? cookies[0]!.slice('dsh_gateway='.length) : '';
  };
  const session = (req: IncomingMessage) => {
    const id = sessionId(req), value = sessions.get(id);
    if (value && value.expires > Date.now()) return value;
    return undefined;
  };
  const origin = (req: IncomingMessage) => req.headers.origin === url.origin;
  const cookie = (id: string, age: number) => `dsh_gateway=${id}; Path=${base || '/'}; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`;
  const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(body)); };
  const body = async (req: IncomingMessage) => {
    let text = ''; let bytes = 0;
    for await (const chunk of req) { bytes += Buffer.byteLength(chunk); if (bytes > 8192) throw new Error('Body too large'); text += chunk.toString(); }
    const value: unknown = JSON.parse(text); if (!object(value)) throw new Error('Invalid body'); return value;
  };
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Referrer-Policy', 'no-referrer');
    const path = (req.url ?? '').split('?')[0]!;
    if (base && path === base && (req.method === 'GET' || req.method === 'HEAD')) {
      const query = (req.url ?? '').slice(path.length);
      res.writeHead(308, { Location: base + '/' + query, 'Cache-Control': 'no-cache' }); res.end(); return;
    }
    if (!(path === base || path.startsWith(base + '/'))) return json(res, 404, { error: 'not_found' });
    const route = path.slice(base.length);
    if (route === '/health' && req.method === 'GET') return json(res, 200, { ok: true });
    if (route === '/api/login' && req.method === 'POST') {
      if (!origin(req)) return json(res, 403, { error: 'forbidden' });
      const ip = req.socket.remoteAddress ?? 'unknown';
      let entry = attempts.get(ip);
      if (!entry || entry.until < Date.now()) { if (attempts.size >= 10000 && !attempts.has(ip)) return json(res, 429, { error: 'rate_limited' }); entry = { count: 0, until: Date.now() + 60000 }; attempts.set(ip, entry); }
      if (++entry.count > (config.loginLimit ?? 10)) return json(res, 429, { error: 'rate_limited' });
      const value = await body(req);
      if (typeof value.token !== 'string' || !matches(value.token)) return json(res, 401, { error: 'unauthorized' });
      let issued; try { issued = sessions.issue(); } catch { return json(res, 500, { error: 'auth_state_unavailable' }); }
      if (!issued) return json(res, 503, { error: 'capacity' });
      res.setHeader('Set-Cookie', cookie(issued.id, Math.floor(sessions.ttlMs / 1000))); return json(res, 200, { csrfToken: issued.session.csrf });
    }
    if (route.startsWith('/api/')) {
      const auth = session(req); if (!auth) return json(res, 401, { error: 'unauthorized' });
      if (route === '/api/me' && req.method === 'GET') {
        try { if (sessions.renew(sessionId(req))) res.setHeader('Set-Cookie', cookie(sessionId(req), Math.floor(sessions.ttlMs / 1000))); }
        catch { return json(res, 500, { error: 'auth_state_unavailable' }); }
        return json(res, 200, { csrfToken: auth.csrf });
      }
      if (route === '/api/runtimes' && req.method === 'GET') return json(res, 200, { runtimes: list() });
      if (route === '/api/logout' && req.method === 'POST') {
        if (!origin(req) || req.headers['x-csrf-token'] !== auth.csrf) return json(res, 403, { error: 'forbidden' });
        const id = sessionId(req);
        try { sessions.delete(id); } catch { return json(res, 500, { error: 'auth_state_unavailable' }); }
        for (const c of clients.values()) if (c.session === id) c.ws.terminate();
        res.setHeader('Set-Cookie', cookie('', 0)); return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not_found' });
    }
    if (route === '/client' || route === '/runtime') return json(res, 404, { error: 'not_found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
    if (!config.staticDir) return json(res, 404, { error: 'not_found' });
    let relative: string;
    try { relative = decodeURIComponent(route || '/'); } catch { return json(res, 404, { error: 'not_found' }); }
    if (relative === '/') relative = '/index.html';
    const parts = relative.slice(1).split('/');
    const extensions: Record<string, string> = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2' };
    const ext = parts.at(-1)?.split('.').at(-1) ?? '';
    if (parts.some(p => !p || p.startsWith('.') || !/^[A-Za-z0-9_.-]+$/.test(p)) || !extensions[ext]) return json(res, 404, { error: 'not_found' });
    let target = resolve(config.staticDir);
    let contents: Buffer;
    try {
      // Reject symlinks in both the configured directory ancestry and requested path.
      let ancestor = '/';
      for (const part of target.split('/').filter(Boolean)) { ancestor = join(ancestor, part); if ((await lstat(ancestor)).isSymbolicLink()) return json(res, 404, { error: 'not_found' }); }
      for (const part of parts) { target = join(target, part); if ((await lstat(target)).isSymbolicLink()) return json(res, 404, { error: 'not_found' }); }
      const stat = await lstat(target);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return json(res, 404, { error: 'not_found' });
      contents = await readFile(target);
    } catch { return json(res, 404, { error: 'not_found' }); }
    res.writeHead(200, { 'Content-Type': extensions[ext]!, 'Content-Length': contents.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" }); res.end(req.method === 'HEAD' ? undefined : contents);
  }
  const server = createServer((req, res) => { void serve(req, res).catch(() => { if (!res.headersSent) json(res, 400, { error: 'invalid_request' }); else res.destroy(); }); });
  server.requestTimeout = 10000; server.headersTimeout = 10000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    const browser = path === base + '/client';
    const runtime = path === base + '/runtime';
    const authorized = browser ? origin(req) && !!session(req) && clients.size < (config.maxClients ?? 1024) : runtime && req.headers.origin === undefined && typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ') && req.headers.authorization.length < 8192 && matches(req.headers.authorization.slice(7)) && peers.size < (config.maxClients ?? 1024) + (config.maxRuntimes ?? 128);
    if (!authorized) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      peers.add(ws); alive.add(ws); ws.on('pong', () => alive.add(ws)); ws.on('error', () => ws.terminate());
      let client: Client | undefined; let connector: Runtime | undefined;
      let frameCount = 0, frameWindow = Date.now();
      const registration = browser ? undefined : setTimeout(() => ws.terminate(), config.registrationTimeoutMs ?? 5000);
      if (browser) { client = { id: nonce(), ws, session: sessionId(req), count: 0, window: Date.now() }; clients.set(client.id, client); clientSessions.set(ws, client.session); send(ws, { type: 'runtimes', runtimes: list() }); }
      ws.on('message', (data, binary) => {
        if (Date.now() - frameWindow > 60000) { frameCount = 0; frameWindow = Date.now(); }
        if (++frameCount > 12000) return ws.close(1008, 'Rate limit');
        if (binary) return ws.close(1008, 'Invalid frame');
        let frame: unknown; try { frame = JSON.parse(data.toString()); } catch { return ws.close(1008, 'Invalid frame'); }
        if (!object(frame)) return ws.close(1008, 'Invalid frame');
        if (client) {
          if ((sessions.get(client.session)?.expires ?? 0) <= Date.now()) { return ws.terminate(); }
          if (Date.now() - client.window > 60000) { client.count = 0; client.window = Date.now(); }
          if (++client.count > 600) return ws.close(1008, 'Rate limit');
          if (frame.type !== 'request' || !validId(frame.id) || !validId(frame.runtimeId) || typeof frame.operation !== 'string' || frame.operation.length < 1 || frame.operation.length > 128) return ws.close(1008, 'Invalid request');
          const runtime = runtimes.get(frame.runtimeId);
          if (!runtime) return void fail(client, frame.id, 'unavailable');
          if (pending.size >= (config.maxPending ?? 4096) || [...pending.values()].filter(p => p.client === client).length >= 64) return void fail(client, frame.id, 'capacity');
          if ([...pending.values()].some(p => p.client === client && p.id === frame.id)) return ws.close(1008, 'Duplicate request');
          const id = nonce(), current = client;
          const timer = setTimeout(() => { pending.delete(id); fail(current, frame.id as string, 'timeout', true); }, config.requestTimeoutMs ?? 30000);
          pending.set(id, { client, runtime, id: frame.id, timer }); runtime.clients.add(client.id);
          send(runtime.ws, { type: 'request', id, operation: frame.operation, payload: frame.payload, clientId: client.id });
        } else if (!connector) {
          if (frame.type !== 'register' || frame.version !== 1 || !validId(frame.runtimeId) || typeof frame.name !== 'string' || frame.name.length < 1 || frame.name.length > 128 || runtimes.has(frame.runtimeId) || (config.runtimeIds && !config.runtimeIds.includes(frame.runtimeId)) || runtimes.size >= (config.maxRuntimes ?? 128)) return ws.close(1008, 'Invalid registration');
          clearTimeout(registration); connector = { id: frame.runtimeId, name: frame.name, ws, clients: new Set() }; runtimes.set(connector.id, connector); send(ws, { type: 'registered', version: 1, runtimeId: connector.id }); publish();
        } else if (frame.type === 'attention') {
          if (!validAttention(frame)) return ws.close(1008, 'Invalid attention');
          void attention.publish(connector.id, frame);
        } else if (frame.type === 'response') {
          if (typeof frame.id !== 'string' || typeof frame.ok !== 'boolean') return ws.close(1008, 'Invalid response');
          const request = pending.get(frame.id); if (!request || request.runtime !== connector) return;
          pending.delete(frame.id); clearTimeout(request.timer);
          send(request.client.ws, { type: 'response', id: request.id, ok: frame.ok, ...(frame.ok ? { result: frame.result } : { error: { code: 'runtime_error', message: 'Runtime request failed', indeterminate: true } }) });
        } else if (frame.type === 'event') {
          if (typeof frame.clientId !== 'string' || !validId(frame.channelId)) return ws.close(1008, 'Invalid event');
          const target = clients.get(frame.clientId); if (target && connector.clients.has(target.id)) send(target.ws, { type: 'event', runtimeId: connector.id, channelId: frame.channelId, event: frame.event });
        } else ws.close(1008, 'Invalid frame');
      });
      ws.on('close', () => {
        clearTimeout(registration); peers.delete(ws);
        if (client) { clients.delete(client.id); for (const r of runtimes.values()) if (r.clients.delete(client.id)) send(r.ws, { type: 'client-close', clientId: client.id }); }
        if (connector) { runtimes.delete(connector.id); publish(); }
        for (const [id, p] of pending) if (p.client === client || p.runtime === connector) { clearTimeout(p.timer); pending.delete(id); if (p.runtime === connector) fail(p.client, p.id, 'unavailable', true); }
      });
    });
  });
  const heartbeat = setInterval(() => {
    for (const c of clients.values()) if (!sessions.get(c.session)) c.ws.terminate();
    try { sessions.prune(); } catch { /* Expired sessions remain unauthorized even when storage is unavailable. */ }
    for (const [ip, entry] of attempts) if (entry.until < Date.now()) attempts.delete(ip);
    for (const ws of peers) { if (!alive.has(ws)) ws.terminate(); else { alive.delete(ws); ws.ping(); } }
  }, config.heartbeatMs ?? 30000); heartbeat.unref();
  return { server, async listen() { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(config.port ?? 8080, config.host ?? '0.0.0.0', () => { server.off('error', reject); resolve(); }); }); return server.address(); }, async close() { attention.close(); clearInterval(heartbeat); for (const p of pending.values()) clearTimeout(p.timer); pending.clear(); for (const ws of peers) ws.terminate(); await new Promise<void>(resolve => wss.close(() => resolve())); if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}
