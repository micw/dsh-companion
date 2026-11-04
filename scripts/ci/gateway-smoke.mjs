import assert from 'node:assert/strict';

const base = process.argv[2] ?? 'http://127.0.0.1:8080/dsh';
let response;
for (let attempt = 0; attempt < 60; attempt++) {
  try {
    response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
    if (response.ok) break;
  } catch { /* Wait for the isolated container, never a running DSH instance. */ }
  await new Promise(resolve => setTimeout(resolve, 500));
}
assert.ok(response?.ok, 'Container health must become ready');
const page = await fetch(`${base}/`);
assert.equal(page.status, 200);
assert.match(page.headers.get('content-type') ?? '', /text\/html/);
assert.match(await page.text(), /<html/i);
// Use the gateway's own installed ws dependency; no new root dependency is needed.
const { default: WebSocket } = await import('../../apps/gateway/node_modules/ws/wrapper.mjs');
const { readFile } = await import('node:fs/promises');
const token = (await readFile(process.argv[3], 'utf8')).trim();
const origin = process.argv[4] ?? new URL(base).origin;
assert.equal((await fetch(`${base}/api/me`)).status, 401);
const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
assert.equal(login.status, 200);
const cookie = login.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie);
const { csrfToken } = await login.json();
assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: cookie } })).status, 200);
const sockets = [];
function connect(path, headers) {
  const ws = new WebSocket(base.replace(/^http/, 'ws') + path, { headers, handshakeTimeout: 5000 });
  sockets.push(ws);
  const queue = []; const waiters = [];
  ws.on('message', data => { const frame = JSON.parse(data.toString()); const waiter = waiters.shift(); if (waiter) waiter(frame); else queue.push(frame); });
  const next = () => new Promise((resolve, reject) => {
    if (queue.length) return resolve(queue.shift());
    const timeout = setTimeout(() => reject(new Error('WebSocket smoke timed out')), 5000);
    waiters.push(frame => { clearTimeout(timeout); resolve(frame); });
  });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { ws, next, opened };
}
try {
  const runtime = connect('/runtime', { Authorization: `Bearer ${token}` });
  await runtime.opened;
  runtime.ws.send(JSON.stringify({ type: 'register', version: 1, runtimeId: 'ci-smoke', name: 'CI mock runtime' }));
  assert.equal((await runtime.next()).type, 'registered');
  const client = connect('/client', { Origin: origin, Cookie: cookie });
  await client.opened;
  assert.equal((await client.next()).type, 'runtimes');
  client.ws.send(JSON.stringify({ type: 'request', id: 'smoke-request', runtimeId: 'ci-smoke', operation: 'list', payload: {} }));
  const request = await runtime.next();
  assert.equal(request.type, 'request');
  runtime.ws.send(JSON.stringify({ type: 'response', id: request.id, ok: true, result: { smoke: true } }));
  const result = await client.next();
  assert.equal(result.id, 'smoke-request');
  assert.deepEqual(result.result, { smoke: true });
  const logout = await fetch(`${base}/api/logout`, { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'X-CSRF-Token': csrfToken } });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: cookie } })).status, 401);
} finally { for (const ws of sockets) ws.terminate(); }
console.log('Gateway health, PWA, cookie authentication and WebSocket relay smoke passed');
