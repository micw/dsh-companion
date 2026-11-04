import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createGateway, configFromEnv } from '../dist/gateway.mjs';
const token = 'test-token-at-least-thirty-two-bytes-long';
async function fixture(t, config = {}) {
  const gateway = createGateway({ token, publicUrl: 'http://localhost:8080/dsh', host: '127.0.0.1', port: 0, ...config });
  const address = await gateway.listen();
  const root = `http://127.0.0.1:${address.port}`;
  t.after(() => gateway.close());
  const request = (path, options = {}) => fetch(root + path, options);
  const login = async () => {
    const res = await request('/dsh/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080', 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.equal(res.status, 200); return { cookie: res.headers.get('set-cookie').split(';')[0], csrf: (await res.json()).csrfToken };
  };
  const connect = async (role, headers) => {
    const ws = new WebSocket(root.replace('http:', 'ws:') + '/dsh/' + role, { headers });
    const inbox = []; const waiters = [];
    ws.on('message', data => { const frame = JSON.parse(data.toString()); const index = waiters.findIndex(w => w.match(frame)); if (index >= 0) { const waiter = waiters.splice(index, 1)[0]; clearTimeout(waiter.timer); waiter.resolve(frame); } else inbox.push(frame); });
    await once(ws, 'open');
    const next = (match = () => true) => { const index = inbox.findIndex(match); if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]); return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('Missing frame')), 2000); waiters.push({ match, resolve, timer }); }); };
    return { ws, next, send: frame => ws.send(JSON.stringify(frame)) };
  };
  const runtime = async (id = 'runtime-a') => { const r = await connect('runtime', { Authorization: `Bearer ${token}` }); r.send({ type: 'register', version: 1, runtimeId: id, name: id }); await r.next(f => f.type === 'registered'); return r; };
  const browser = async cookie => connect('client', { Origin: 'http://localhost:8080', Cookie: cookie });
  return { request, login, connect, runtime, browser, root };
}
test('authentication, exact origin, subpath, csrf and logout socket invalidation', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/health')).status, 404);
  assert.equal((await f.request('/dsh/health')).status, 200);
  assert.equal((await f.request('/dsh/api/me')).status, 401);
  assert.equal((await f.request('/dsh/api/login', { method: 'POST', body: JSON.stringify({ token }) })).status, 403);
  assert.equal((await f.request('/dsh/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080' }, body: JSON.stringify({ token: 'wrong' }) })).status, 401);
  const { cookie, csrf } = await f.login();
  const me = await f.request('/dsh/api/me', { headers: { Cookie: cookie } }); assert.equal((await me.json()).csrfToken, csrf);
  const c = await f.browser(cookie); await c.next();
  assert.equal((await f.request('/dsh/api/logout', { method: 'POST', headers: { Origin: 'http://localhost:8080', Cookie: cookie } })).status, 403);
  const closed = once(c.ws, 'close');
  assert.equal((await f.request('/dsh/api/logout', { method: 'POST', headers: { Origin: 'http://localhost:8080', Cookie: cookie, 'X-CSRF-Token': csrf } })).status, 200);
  await closed; assert.equal((await f.request('/dsh/api/me', { headers: { Cookie: cookie } })).status, 401);
});
test('generic routing, untrusted response clientId, event isolation and client-close', async t => {
  const f = await fixture(t); const a = await f.runtime(); const b = await f.runtime('runtime-b');
  const { cookie } = await f.login(); const c = await f.browser(cookie); const d = await f.browser(cookie); await c.next(); await d.next();
  c.send({ type: 'request', id: 'one', runtimeId: 'runtime-a', operation: 'arbitrary.operation', payload: { nested: true } });
  const routed = await a.next(f => f.type === 'request'); assert.notEqual(routed.id, 'one'); assert.deepEqual(routed.payload, { nested: true });
  b.send({ type: 'response', id: routed.id, ok: true, result: 'wrong' });
  a.send({ type: 'response', id: routed.id, clientId: 'forged', ok: true, result: 42 });
  assert.equal((await c.next(f => f.type === 'response')).result, 42);
  b.send({ type: 'event', clientId: routed.clientId, channelId: 'stream', event: 'wrong' });
  a.send({ type: 'event', clientId: routed.clientId, channelId: 'stream', event: 'correct' });
  assert.deepEqual(await c.next(f => f.type === 'event'), { type: 'event', runtimeId: 'runtime-a', channelId: 'stream', event: 'correct' });
  c.ws.close(); assert.equal((await a.next(f => f.type === 'client-close')).clientId, routed.clientId);
});
test('runtime disconnect is indeterminate, reconnect permits new requests, timeout and capacity', async t => {
  const f = await fixture(t, { requestTimeoutMs: 80, maxPending: 1 }); const r = await f.runtime(); const { cookie } = await f.login(); const c = await f.browser(cookie); await c.next();
  const send = id => c.send({ type: 'request', id, runtimeId: 'runtime-a', operation: 'opaque', payload: null });
  send('first'); await r.next(f => f.type === 'request'); send('second'); assert.equal((await c.next(f => f.id === 'second')).error.code, 'capacity');
  r.ws.terminate(); const failed = await c.next(f => f.id === 'first'); assert.equal(failed.error.code, 'unavailable'); assert.equal(failed.error.indeterminate, true);
  const replacement = await f.runtime(); send('third'); await replacement.next(f => f.type === 'request'); assert.equal((await c.next(f => f.id === 'third')).error.indeterminate, true);
});
test('runtime role rejects browser Origin, duplicate registrations and registration deadline', async t => {
  const f = await fixture(t, { registrationTimeoutMs: 50 });
  const rejected = new WebSocket(f.root.replace('http:', 'ws:') + '/dsh/runtime', { headers: { Authorization: `Bearer ${token}`, Origin: 'http://localhost:8080' } });
  const [error] = await once(rejected, 'error'); assert.match(error.message, /401/);
  await f.runtime(); const duplicate = await f.connect('runtime', { Authorization: `Bearer ${token}` }); const closed = once(duplicate.ws, 'close'); duplicate.send({ type: 'register', version: 1, runtimeId: 'runtime-a', name: 'duplicate' }); assert.equal((await closed)[0], 1008);
  const idle = await f.connect('runtime', { Authorization: `Bearer ${token}` }); await once(idle.ws, 'close');
});
test('static files cannot expose symlinks, traversal or API SPA fallbacks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-static-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.html'), '<!doctype html>'); await writeFile(join(dir, 'secret.txt'), 'secret'); await symlink(join(dir, 'secret.txt'), join(dir, 'leak.json'));
  const f = await fixture(t, { staticDir: dir });
  const redirect = await f.request('/dsh?test=1', { redirect: 'manual' }); assert.equal(redirect.status, 308); assert.equal(redirect.headers.get('location'), '/dsh/?test=1');
  const page = await f.request('/dsh/'); assert.equal(page.status, 200); assert.equal(page.headers.get('referrer-policy'), 'no-referrer'); assert.equal(page.headers.get('cache-control'), 'no-cache');
  const head = await f.request('/dsh/', { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), page.headers.get('content-length')); assert.equal(await head.text(), '');
  assert.equal((await f.request('/dsh/leak.json')).status, 404);
  assert.equal((await f.request('/dsh/secret.txt')).status, 404);
  assert.equal((await f.request('/dsh/%2e%2e%2fsecret.json')).status, 404);
  assert.notEqual((await f.request('/dsh/api/nonexistent')).status, 200);
  assert.equal((await f.request('/dsh/not-found.js')).status, 404);
});
test('expired browser sessions are rejected before heartbeat on inbound and outbound frames', async t => {
  const f = await fixture(t, { heartbeatMs: 60000 }); const runtime = await f.runtime(); const { cookie } = await f.login();
  const inbound = await f.browser(cookie), outbound = await f.browser(cookie); await inbound.next(); await outbound.next();
  outbound.send({ type: 'request', id: 'pending', runtimeId: 'runtime-a', operation: 'opaque' }); const routed = await runtime.next(f => f.type === 'request');
  const originalNow = Date.now; const future = originalNow() + 30 * 86400000 + 1;
  const inboundClosed = once(inbound.ws, 'close'), outboundClosed = once(outbound.ws, 'close');
  Date.now = () => future;
  try {
    inbound.send({ type: 'request', id: 'expired', runtimeId: 'runtime-a', operation: 'opaque' });
    runtime.send({ type: 'response', id: routed.id, ok: true, result: 'must not be delivered' });
    await Promise.all([inboundClosed, outboundClosed]);
    assert.equal((await f.request('/dsh/api/me', { headers: { Cookie: cookie } })).status, 401);
  } finally { Date.now = originalNow; }
});
test('payload limit, runtime allowlist and oversized login body', async t => {
  const f = await fixture(t, { runtimeIds: ['allowed'] });
  const denied = await f.connect('runtime', { Authorization: `Bearer ${token}` }); const rejected = once(denied.ws, 'close'); denied.send({ type: 'register', version: 1, runtimeId: 'other', name: 'other' }); assert.equal((await rejected)[0], 1008);
  const { cookie } = await f.login(); const c = await f.browser(cookie); await c.next(); const closed = once(c.ws, 'close'); c.ws.send('x'.repeat(1024 * 1024 + 1)); assert.equal((await closed)[0], 1009);
  assert.equal((await f.request('/dsh/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080' }, body: JSON.stringify({ token: 'x'.repeat(9000) }) })).status, 400);
});
test('attention requires a registered runtime and rejects invalid arbitrary click metadata', async t => {
  const f = await fixture(t); const runtime = await f.runtime();
  runtime.send({ type: 'attention', eventId: 'one', sessionId: 'session', kind: 'completed' });
  const closed = once(runtime.ws, 'close'); runtime.send({ type: 'attention', eventId: 'two', sessionId: 'session', kind: 'completed', click: 'https://evil.example' }); assert.equal((await closed)[0], 1008);
});
test('config and resource bounds fail closed', async t => {
  assert.throws(() => configFromEnv({ NODE_ENV: 'production', DSH_GATEWAY_TOKEN: token }));
  assert.equal(configFromEnv({ NODE_ENV: 'production', DSH_GATEWAY_TOKEN: token, DSH_GATEWAY_PUBLIC_URL: 'https://example.org/dsh' }).publicUrl, 'https://example.org/dsh');
  assert.throws(() => createGateway({ token: 'short' }));
  assert.throws(() => createGateway({ token, publicUrl: 'http://example.org/dsh' }));
  assert.throws(() => createGateway({ token, publicUrl: 'https://example.org/dsh/' }));
  const f = await fixture(t, { loginLimit: 1, maxSessions: 1 }); await f.login();
  assert.equal((await f.request('/dsh/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080' }, body: JSON.stringify({ token }) })).status, 429);
});
