#!/usr/bin/env node
/** Explicit, keyless connector smoke against an isolated instance of an existing payload. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createAdapter } from '../packages/runtime-connector/lib/adapter.mjs';
import { createGateway } from '../apps/gateway/dist/gateway.mjs';
import WebSocket from '../apps/gateway/node_modules/ws/wrapper.mjs';

const { values } = parseArgs({ options: { payload: { type: 'string' }, 'managed-remote': { type: 'boolean', default: false } }, strict: true });
if (!values.payload) throw new Error('Usage: smoke-remote-runtime.mjs --payload <existing-runtime-payload>');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'dsh-companion-remote-smoke-'));
const origin = `http://127.0.0.1:${await freePort()}`;
const stateFile = join(temporary, 'runtime.json');
let child;
let state;
let adapter;
let graph;
let gateway;
let connectorChild;
let browserSocket;
const deadline = Date.now() + 90_000;
const bounded = promise => Promise.race([promise, new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error('Isolated runtime smoke timed out')), Math.max(1, deadline - Date.now()));
  timer.unref();
})]);
try {
  // The packaged client is CommonJS; the product checkout's type:module must not change its interpretation.
  const clientModule = join(temporary, 'client-runtime.cjs');
  await copyFile(join(payload, 'client-runtime.js'), clientModule);
  const home = join(temporary, 'dsh-home');
  const profile = join(home, 'profiles', 'dsh-companion');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-dsh-companion',
    private: true, dependencies: {}, dsh: { profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...(manifest.launch.profileBundles ?? [])],
      patchReload: 'startup',
    } } }), { mode: 0o600 });
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n', { mode: 0o600 });
  const configFile = join(temporary, 'supervisor-config.json');
  await writeFile(configFile, JSON.stringify({ version: 1, stateFile,
    command: join(payload, manifest.launch.executable),
    args: [...manifest.launch.args, '--port', new URL(origin).port], cwd: temporary, origin,
    environment: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
    clientModule, runtimeId: 'source',
  }), { mode: 0o600 });
  // Direct payload execution avoids copying its installation and never discovers shared runtime state.
  child = spawn(process.execPath, [join(payload, 'supervisor.mjs'), configFile], {
    cwd: temporary, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', detached: process.platform !== 'win32',
  });
  while (!state) {
    if (child.exitCode !== null) throw new Error('Isolated supervisor exited before readiness');
    try {
      const candidate = JSON.parse(await readFile(stateFile, 'utf8'));
      if (candidate.runtime?.state === 'ready') state = candidate;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!state) await bounded(new Promise(resolveDelay => setTimeout(resolveDelay, 100)));
  }
  assert.equal(state.runtime.origin, origin);
  const bootstrap = await bounded(fetch(new URL('/v1/bootstrap', state.controlOrigin), {
    headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(10_000),
  }));
  assert.equal(bootstrap.ok, true);
  const launch = new URL((await bootstrap.json()).launchUrl);
  assert.equal(launch.origin, origin);
  const exchange = await bounded(fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }));
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie);
  const module = await import(pathToFileURL(clientModule).href);
  const Client = module.DshWebClient ?? module.default?.DshWebClient;
  graph = await bounded(Client.connect({ origin, cookie }));
  const sessionId = await bounded(graph.sessions.create({ cwd: temporary, sessionId: randomUUID() }));
  const events = [];
  adapter = createAdapter({ origin, cookie, clientModule,
    emit: (clientId, channelId, event) => events.push({ clientId, channelId, event }) });
  const listed = await bounded(adapter.execute('smoke', 'sessions.list', {}));
  assert.ok(listed.sessions.some(session => session.sessionId === sessionId));
  assert.equal(listed.sessionSearch, true);
  // Exercise the standalone connector's real owner-scoped discovery route without attaching a chat.
  const page = await bounded(adapter.execute('smoke', 'sessions.search', { query: 'kulki' }));
  assert.deepEqual(page.items, []);
  assert.equal(page.hasMore, false);
  assert.equal(typeof page.indexing, 'boolean');
  await bounded(adapter.execute('smoke', 'session.attach', { sessionId, channelId: 'chat' }));
  assert.ok(events.some(frame => frame.event.type === 'reset'));
  assert.ok(events.some(frame => frame.event.type === 'historyState'));
  await bounded(adapter.execute('smoke', 'session.history', { channelId: 'chat' }));
  // An empty Session has no active turn: cancellation may explicitly report Agent unavailability.
  try {
    await bounded(adapter.execute('smoke', 'session.stop', { channelId: 'chat' }));
  } catch (error) {
    if (!/^(?:session\/agent-unavailable|gateway\/invocation-unavailable|session\/not-found):/u.test(error.message)) throw error;
  }
  await adapter.execute('smoke', 'session.detach', { channelId: 'chat' });
  // Exercise the deployed-style connector entrypoint and generic gateway, not only the adapter seam.
  const gatewayPort = await freePort();
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}/dsh`;
  const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  const tokenFile = join(temporary, 'gateway-token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  gateway = createGateway({ token, publicUrl: gatewayUrl, port: gatewayPort, host: '127.0.0.1' });
  await gateway.listen();
  let targetRuntimeId = 'isolated';
  let managed;
  if (values['managed-remote']) {
    const contribution = await import(pathToFileURL(resolve('packages/remote-access/lib/typert.remote-client.js')).href);
    const removeMount = await graph.remote.$mount(contribution.default);
    managed = { removeMount, service: graph.remote.companionRemoteAccess };
    const unwrap = result => { assert.equal(result.ok, true); return result.value; };
    const before = unwrap(await managed.service.manage({ kind: 'load' }));
    assert.equal(before.enabled, false);
    assert.equal(before.tokenConfigured, false);
    const configured = unwrap(await managed.service.manage({ kind: 'save', revision: before.revision, enabled: true,
      gatewayUrl, displayName: 'Isolated managed runtime', token }));
    assert.equal(configured.tokenConfigured, true);
    assert.equal(JSON.stringify(configured).includes(token), false);
    targetRuntimeId = configured.runtimeId;
    managed.revision = configured.revision;
    const secretDocument = await readFile(join(temporary, 'dsh-home', '.credentials.yaml'), 'utf8');
    assert.ok(secretDocument.includes('DSH_COMPANION_REMOTE_GATEWAY_TOKEN'));
    const patch = await readFile(join(temporary, 'dsh-home', 'profiles', 'dsh-companion', 'cordis.patch.yml'), 'utf8');
    assert.equal(patch.includes(token), false);
  } else {
    connectorChild = spawn(process.execPath, [resolve('packages/runtime-connector/lib/connector.mjs')], {
      cwd: resolve('.'), env: { ...process.env, DSH_CONNECTOR_STATE_FILE: stateFile,
        DSH_CONNECTOR_GATEWAY_URL: gatewayUrl, DSH_CONNECTOR_TOKEN_FILE: tokenFile,
        DSH_CONNECTOR_RUNTIME_ID: 'isolated', DSH_CONNECTOR_NAME: 'Isolated smoke' }, stdio: 'ignore',
    });
  }
  const login = await bounded(fetch(gatewayUrl + '/api/login', { method: 'POST',
    headers: { Origin: new URL(gatewayUrl).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }));
  assert.equal(login.status, 200);
  const gatewayCookie = login.headers.get('set-cookie').split(';')[0];
  browserSocket = new WebSocket(gatewayUrl.replace('http:', 'ws:') + '/client', {
    headers: { Origin: new URL(gatewayUrl).origin, Cookie: gatewayCookie },
  });
  const frames = []; const waiters = [];
  browserSocket.on('error', () => {});
  browserSocket.on('message', data => {
    const frame = JSON.parse(data.toString()); frames.push(frame);
    for (const waiter of [...waiters]) if (waiter.matches(frame)) {
      waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(frame);
    }
  });
  const wait = matches => bounded(frames.find(matches) ? Promise.resolve(frames.find(matches))
    : new Promise(resolveWait => waiters.push({ matches, resolve: resolveWait })));
  await wait(frame => frame.type === 'runtimes' && frame.runtimes.some(runtime => runtime.runtimeId === targetRuntimeId));
  let requestNumber = 0;
  const remote = async (operation, requestPayload) => {
    const id = `smoke-${++requestNumber}`;
    browserSocket.send(JSON.stringify({ type: 'request', id, runtimeId: targetRuntimeId, operation, payload: requestPayload }));
    const response = await wait(frame => frame.type === 'response' && frame.id === id);
    assert.equal(response.ok, true, JSON.stringify(response.error)); return response.result;
  };
  const remoteList = await remote('sessions.list', {});
  assert.ok(remoteList.sessions.some(session => session.sessionId === sessionId));
  await remote('session.attach', { sessionId, channelId: 'remote-chat' });
  assert.ok(frames.some(frame => frame.type === 'event' && frame.channelId === 'remote-chat' && frame.event.type === 'historyState'));
  await remote('session.history', { channelId: 'remote-chat' });
  await remote('session.detach', { channelId: 'remote-chat' });
  if (managed) {
    const disconnected = await managed.service.manage({ kind: 'disconnect', revision: managed.revision });
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.value.enabled, false);
    assert.equal(disconnected.value.runtimeId, targetRuntimeId);
    await managed.removeMount();
  }
  console.log(values['managed-remote'] ? 'Isolated DSH Credential Store remote configuration and gateway smoke passed'
    : 'Isolated pinned-runtime connector and gateway smoke passed');
} finally {
  browserSocket?.terminate();
  if (connectorChild && connectorChild.exitCode === null) {
    connectorChild.kill('SIGTERM');
    await Promise.race([new Promise(done => connectorChild.once('exit', done)), new Promise(done => setTimeout(done, 3000))]);
    if (connectorChild.exitCode === null) connectorChild.kill('SIGKILL');
  }
  await gateway?.close();
  await adapter?.dispose();
  if (graph) await Promise.race([graph.dispose(), new Promise(resolveDelay => setTimeout(resolveDelay, 2000))]);
  if (state) await fetch(new URL('/v1/stop', state.controlOrigin), { method: 'POST',
    headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(3000),
  }).catch(() => {});
  if (child && child.exitCode === null) {
    await Promise.race([new Promise(resolveExit => child.once('exit', resolveExit)),
      new Promise(resolveDelay => setTimeout(resolveDelay, 3000))]);
    if (child.exitCode === null) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await Promise.race([new Promise(resolveExit => child.once('exit', resolveExit)),
        new Promise(resolveDelay => setTimeout(resolveDelay, 2000))]);
      if (child.exitCode === null) {
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
  }
  await rm(temporary, { recursive: true, force: true });
}
async function freePort() {
  const server = createServer();
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const { port } = server.address();
  await new Promise((yes, no) => server.close(error => error ? no(error) : yes()));
  return port;
}
