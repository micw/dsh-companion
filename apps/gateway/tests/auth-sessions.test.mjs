import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, chmodSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { createGateway, configFromEnv } from '../dist/gateway.mjs';
const bundled = await build({ entryPoints: [new URL('../src/auth-sessions.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false });
const { SessionStore, DAY_MS } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const token = 'test-token-at-least-thirty-two-bytes-long';
function state(t) { const dir = mkdtempSync(join(tmpdir(), 'gateway-auth-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return join(dir, 'sessions.json'); }
test('store restart, renewal, expiry pruning, capacity, logout and rotation', t => {
  const authStateFile = state(t); let now = 1700000000000;
  const options = { token, authStateFile, now: () => now, maxSessions: 1 };
  let store = new SessionStore(options); const issued = store.issue();
  assert.equal(store.issue(), undefined); assert.equal(store.renew(issued.id), undefined);
  const disk = readFileSync(authStateFile, 'utf8'); assert.ok(!disk.includes(token)); assert.ok(!disk.includes(issued.id));
  assert.equal(statSync(authStateFile).mode & 0o777, 0o600); assert.equal(statSync(join(authStateFile, '..')).mode & 0o777, 0o700);
  store = new SessionStore(options); assert.equal(store.get(issued.id).csrf, issued.session.csrf);
  now += DAY_MS; assert.equal(store.renew(issued.id).expires, now + 30 * DAY_MS);
  store = new SessionStore(options); assert.equal(store.get(issued.id).expires, now + 30 * DAY_MS);
  store.delete(issued.id); assert.equal(new SessionStore(options).get(issued.id), undefined);
  const rotated = store.issue(); assert.equal(new SessionStore({ ...options, token: token + 'rotated' }).get(rotated.id), undefined);
  store = new SessionStore(options); const expired = store.issue(); now += 30 * DAY_MS + 1;
  assert.equal(store.get(expired.id), undefined); assert.ok(store.issue());
});
test('malformed, duplicate, oversized, insecure and symlink state fail closed', t => {
  const file = state(t); const options = { token, authStateFile: file }; const store = new SessionStore(options); store.issue();
  const original = readFileSync(file, 'utf8');
  for (const data of ['{', JSON.stringify({ ...JSON.parse(original), extra: true }), JSON.stringify({ ...JSON.parse(original), sessions: [...JSON.parse(original).sessions, ...JSON.parse(original).sessions] }), ' '.repeat(16 * 1024 * 1024 + 1)]) {
    writeFileSync(file, data, { mode: 0o600 }); assert.throws(() => new SessionStore(options), /Cannot initialize browser auth state/);
  }
  writeFileSync(file, original); chmodSync(file, 0o644); assert.throws(() => new SessionStore(options));
  const link = join(file, '..', 'link.json'); symlinkSync(file, link); assert.throws(() => new SessionStore({ ...options, authStateFile: link }));
  const directoryLink = join(file, '..', 'directory-link'); symlinkSync(join(file, '..'), directoryLink); assert.throws(() => new SessionStore({ ...options, authStateFile: join(directoryLink, 'sessions.json') }));
  assert.throws(() => new SessionStore({ ...options, authStateFile: join(file, '..') }));
  chmodSync(file, 0o600);
  for (const value of [null, 'not-a-number', Number.MAX_SAFE_INTEGER]) {
    const data = JSON.parse(original); data.sessions[0].expires = value;
    writeFileSync(file, JSON.stringify(data)); assert.throws(() => new SessionStore(options));
  }
});
test('owned fsGroup-remounted state is made private before loading without losing login', t => {
  const file = state(t); const options = { token, authStateFile: file }; const issued = new SessionStore(options).issue();
  chmodSync(file, 0o660);
  assert.equal(new SessionStore(options).get(issued.id).csrf, issued.session.csrf);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});
test('config accepts bounded days and canonical absolute state path', () => {
  assert.equal(configFromEnv({}).browserSessionTtlMs, 30 * DAY_MS);
  assert.equal(configFromEnv({ DSH_GATEWAY_BROWSER_SESSION_DAYS: '90', DSH_GATEWAY_AUTH_STATE_FILE: '/var/lib/dsh/auth/sessions.json' }).browserSessionTtlMs, 90 * DAY_MS);
  for (const days of ['0', '91', '1.5', 'NaN', '', ' 30']) assert.throws(() => configFromEnv({ DSH_GATEWAY_BROWSER_SESSION_DAYS: days }));
  for (const path of ['relative.json', '/', '/tmp/../sessions.json', '/tmp/sessions.json/', '']) assert.throws(() => createGateway({ token, authStateFile: path }));
  for (const browserSessionTtlMs of [0, NaN, Infinity, 91 * DAY_MS]) assert.throws(() => createGateway({ token, browserSessionTtlMs }));
});
test('HTTP restart preserves cookie, renews after one day, persists logout and rotation', async t => {
  const authStateFile = state(t); let gateway;
  const start = async (secret = token) => { gateway = createGateway({ token: secret, authStateFile, publicUrl: 'http://localhost:8080/dsh', host: '127.0.0.1', port: 0 }); const address = await gateway.listen(); return `http://127.0.0.1:${address.port}/dsh`; };
  t.after(async () => { if (gateway) await gateway.close(); });
  let root = await start(); const origin = 'http://localhost:8080';
  const login = await fetch(root + '/api/login', { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ token }) });
  assert.equal(login.status, 200); assert.match(login.headers.get('set-cookie'), /Max-Age=2592000/);
  const cookie = login.headers.get('set-cookie').split(';')[0], csrf = (await login.json()).csrfToken;
  await gateway.close(); root = await start();
  assert.equal((await fetch(root + '/api/me', { headers: { Cookie: cookie } })).status, 200);
  const originalNow = Date.now; Date.now = () => originalNow() + DAY_MS + 1;
  try { const me = await fetch(root + '/api/me', { headers: { Cookie: cookie } }); assert.equal(me.status, 200); assert.match(me.headers.get('set-cookie'), /Max-Age=2592000/); } finally { Date.now = originalNow; }
  for (const headers of [{ Origin: 'http://evil.example', 'X-CSRF-Token': csrf }, { Origin: origin, 'X-CSRF-Token': 'wrong' }]) assert.equal((await fetch(root + '/api/logout', { method: 'POST', headers: { ...headers, Cookie: cookie } })).status, 403);
  assert.equal((await fetch(root + '/api/logout', { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'X-CSRF-Token': csrf } })).status, 200);
  await gateway.close(); root = await start(); assert.equal((await fetch(root + '/api/me', { headers: { Cookie: cookie } })).status, 401);
  const next = await fetch(root + '/api/login', { method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ token }) }); const nextCookie = next.headers.get('set-cookie').split(';')[0];
  await gateway.close(); root = await start(token + 'rotation'); assert.equal((await fetch(root + '/api/me', { headers: { Cookie: nextCookie } })).status, 401);
});
test('failed login/logout persistence publishes neither authentication nor cookie clearing', async t => {
  const authStateFile = state(t); const gateway = createGateway({ token, authStateFile, publicUrl: 'http://localhost:8080/dsh', host: '127.0.0.1', port: 0 });
  t.after(() => gateway.close()); const address = await gateway.listen(); const root = `http://127.0.0.1:${address.port}/dsh`;
  const login = () => fetch(root + '/api/login', { method: 'POST', headers: { Origin: 'http://localhost:8080' }, body: JSON.stringify({ token }) });
  const authenticated = await login(); const cookie = authenticated.headers.get('set-cookie').split(';')[0], csrf = (await authenticated.json()).csrfToken;
  chmodSync(authStateFile, 0o644);
  const rejected = await login(); assert.equal(rejected.status, 500); assert.equal(rejected.headers.get('set-cookie'), null);
  const logout = await fetch(root + '/api/logout', { method: 'POST', headers: { Cookie: cookie, Origin: 'http://localhost:8080', 'X-CSRF-Token': csrf } }); assert.equal(logout.status, 500); assert.equal(logout.headers.get('set-cookie'), null);
  assert.equal((await fetch(root + '/api/me', { headers: { Cookie: cookie } })).status, 200);
});
