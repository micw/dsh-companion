#!/usr/bin/env node
/** Keyless real-runtime regression: stable DshClient readiness and explicit retry after restart. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { payload: { type: 'string' } }, strict: true });
if (!values.payload) throw new Error('Usage: smoke-runtime-restart.mjs --payload <existing-verified-payload>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'dsh-companion-runtime-restart-'));
const deadline = Date.now() + 120_000;
const timers = new Set();
function bounded(promise, timeout = deadline - Date.now()) {
  return new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('Runtime restart smoke deadline exceeded')), Math.max(1, timeout));
    timer.unref(); timers.add(timer);
    Promise.resolve(promise).then(accept, reject).finally(() => { clearTimeout(timer); timers.delete(timer); });
  });
}
const pause = () => bounded(new Promise(done => setTimeout(done, 50)));
const fixture = 'Runtime restart explicit retry fixture';
const connectionStates = [];
let modelError, modelRequests = 0, supervisor, state, source, graph, reference;
const supervisors = [];
const sink = new Proxy({ backendConnection(snapshot) { connectionStates.push({ phase: snapshot.phase, ready: snapshot.ready }); } },
  { get: (target, key) => target[key] ?? (() => {}) });
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.headers.authorization, undefined, 'Loopback model must not receive credentials');
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'restart-smoke' }] })); return;
    }
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    // Title/auxiliary requests may contain the fixture too; only the actual agent advertises tools.
    const actual = Array.isArray(parsed.tools) && parsed.tools.length > 0 && parsed.messages.some(message => message.role === 'user'
      && (message.content === fixture || (Array.isArray(message.content)
        && message.content.some(block => block.type === 'text' && block.text === fixture))));
    if (actual) { modelRequests++; assert.ok(modelRequests <= 1, 'No automatic resend or duplicate model turn'); }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: 'restart-smoke',
      object: 'chat.completion.chunk', created: 1, model: 'restart-smoke', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    chunk({ role: 'assistant', content: actual ? 'Explicit retry succeeded.' : 'Runtime restart smoke' });
    chunk({}, 'stop'); response.end('data: [DONE]\n\n');
  } catch (error) {
    modelError = error;
    if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Restart smoke fixture validation failed' } }));
  }
});
async function until(predicate) {
  while (!predicate()) { if (modelError) throw modelError; await pause(); }
  if (modelError) throw modelError;
}
async function stopOwned() {
  if (state) await fetch(new URL('/v1/stop', state.controlOrigin), { method: 'POST',
    headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  if (supervisor?.exitCode === null) {
    await bounded(new Promise(done => supervisor.once('exit', done)), 3000).catch(() => {});
    if (supervisor.exitCode === null) {
      try { process.kill(-supervisor.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      await bounded(new Promise(done => supervisor.once('exit', done)), 2000).catch(() => {});
    }
  }
}
try {
  await new Promise(done => model.listen(0, '127.0.0.1', done));
  const portProbe = createServer(); await new Promise(done => portProbe.listen(0, '127.0.0.1', done));
  const port = portProbe.address().port; await new Promise(done => portProbe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const clientModule = join(temporary, 'client-runtime.cjs');
  await copyFile(join(payload, 'client-runtime.js'), clientModule);
  const home = join(temporary, 'dsh-home');
  const profile = join(home, 'profiles', 'dsh-companion');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-dsh-companion', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...(manifest.launch.profileBundles ?? [])],
      patchReload: 'startup' } } }), { mode: 0o600 });
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n', { mode: 0o600 });
  const stateFile = join(temporary, 'runtime.json');
  const configFile = join(temporary, 'supervisor-config.json');
  await writeFile(configFile, JSON.stringify({ version: 1, stateFile, command: join(payload, manifest.launch.executable),
    args: [...manifest.launch.args, '--port', String(port)], cwd: temporary, origin,
    environment: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, clientModule, runtimeId: 'source' }), { mode: 0o600 });
  // Never inherit provider credentials or DSH ownership/auth configuration from the calling process.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|TMPDIR|TEMP|TMP|LANG|LC_.*|SYSTEMROOT)$/u.test(key)));
  // Startup state polling is asynchronous; keep it separate from snapshot-only until().
  async function start(previous) {
    const log = await open(join(temporary, `supervisor-${supervisors.length}.log`), 'a', 0o600);
    try {
      supervisor = spawn(process.execPath, [join(payload, 'supervisor.mjs'), configFile], {
        cwd: temporary, env: { ...environment, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', log.fd, log.fd], detached: true,
      }); supervisors.push(supervisor);
    } finally { await log.close(); }
    while (true) {
      if (supervisor.exitCode !== null) throw new Error('Owned supervisor exited before readiness');
      try {
        const candidate = JSON.parse(await readFile(stateFile, 'utf8'));
        if (candidate.runtime?.state === 'ready' && (!previous || (candidate.runtime.pid !== previous.runtime.pid
          && candidate.runtime.startedAt !== previous.runtime.startedAt))) { state = candidate; break; }
      } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      await pause();
    }
    assert.equal(state.runtime.origin, origin);
  }
  await start();
  const bootstrap = await bounded(fetch(new URL('/v1/bootstrap', state.controlOrigin), {
    headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(10_000) }));
  assert.equal(bootstrap.ok, true);
  const launchUrl = new URL((await bootstrap.json()).launchUrl); assert.equal(launchUrl.origin, origin);
  const exchange = await bounded(fetch(launchUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }));
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]; assert.ok(cookie);
  const sdk = await import(pathToFileURL(clientModule).href);
  const Client = sdk.DshWebClient ?? sdk.default?.DshWebClient;
  graph = await bounded(Client.connect({ origin, cookie }));
  const compiled = await import(pathToFileURL(join(root, 'vscode/out/dshClient.js')).href);
  const DshClient = compiled.DshClient ?? compiled.default?.DshClient;
  source = await bounded(DshClient.connect(cookie, temporary, sink, undefined, clientModule, origin));
  const settings = await bounded(source.createProviderInstance('openai-compatible', { displayName: 'Isolated restart smoke', enabled: true,
    baseURL: `http://127.0.0.1:${model.address().port}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: 'restart-smoke', contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text'] }] }));
  const provider = settings.providers.find(item => item.name === 'Isolated restart smoke'); assert.ok(provider);
  const sessionId = await bounded(graph.sessions.create({ sessionId: randomUUID(), cwd: temporary }));
  source.dispose();
  source = await bounded(DshClient.connect(cookie, temporary, sink, sessionId, clientModule, origin));
  await bounded(awaitSmokeRoute(graph, source, { provider: provider.id, model: 'restart-smoke' }));
  await bounded(source.selectModel({ provider: provider.id, model: 'restart-smoke' }));
  reference = graph.sessions.retain(sessionId, { source: 'runtime-restart-smoke' });
  const binding = await bounded(reference.ready);
  const events = () => binding.eventSource.getSnapshot().entries.map(entry => entry.event);
  // Runtime context also uses user/message; distinguish actual human submissions from injected context.
  const userMessages = () => events().filter(event => event.type === 'user/message' && event.data.source?.kind === 'user');
  const fixtureMessages = () => events().filter(event => event.type === 'user/message'
    && event.data.content.some(block => block.type === 'text' && block.text === fixture));
  await until(() => connectionStates.at(-1)?.phase === 'connected' && connectionStates.at(-1)?.ready === true);
  assert.equal(source.sessionId, sessionId); assert.equal(modelRequests, 0); assert.equal(userMessages().length, 0);
  // Use the generated Remote codec against the installed plugin and an isolated home.
  const preferences = await import(pathToFileURL(join(root, 'packages/model-preferences/lib/typert.remote-client.js')).href);
  const unmount = await graph.remote.$mount(preferences.default);
  const preference = { provider: provider.id, model: 'preference-smoke', options: { context: 'long' }, reasoningEffort: 'high' };
  const saved = await bounded(graph.remote.companionModelPreferences.set(preference));
  assert.equal(saved.ok, true, 'Runtime must accept a picker preference');
  const originalClient = source;
  const previous = state;
  const lifecycleStart = connectionStates.length;
  await stopOwned();
  await until(() => connectionStates.slice(lifecycleStart).some(snapshot => !snapshot.ready));
  const pendingBefore = binding.session.getSnapshot().pendingSubmissions.length;
  await assert.rejects(bounded(source.prompt(fixture, 'offline-restart-attempt')), error =>
    error.name === 'DshPromptSubmissionError' && error.disposition === 'notSent');
  assert.equal(binding.session.getSnapshot().pendingSubmissions.length, pendingBefore, 'Offline guard must not begin a submission');
  assert.equal(binding.session.getSnapshot().promptError, null, 'Offline guard must not call native session.prompt');
  assert.equal(modelRequests, 0); assert.equal(userMessages().length, 0);
  await start(previous);
  await until(() => connectionStates.at(-1)?.phase === 'connected' && connectionStates.at(-1)?.ready === true);
  assert.equal(source, originalClient); assert.equal(source.sessionId, sessionId);
  const restored = await bounded(graph.remote.companionModelPreferences.list());
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.value, [preference], 'Picker preferences must survive a Runtime restart');
  const reset = await bounded(graph.remote.companionModelPreferences.reset(preference.provider, preference.model));
  assert.equal(reset.ok, true);
  assert.deepEqual((await bounded(graph.remote.companionModelPreferences.list())).value, []);
  await unmount();
  assert.equal(modelRequests, 0, 'Restart must not replay the rejected prompt'); assert.equal(userMessages().length, 0);
  assert.equal(fixtureMessages().length, 0, 'Rejected fixture must not appear in any canonical message before explicit retry');
  await bounded(source.prompt(fixture, 'explicit-restart-retry'));
  await until(() => events().some(event => event.type === 'turn/end'));
  assert.equal(modelRequests, 1, 'Exactly one explicit user retry reaches the loopback model');
  assert.equal(userMessages().length, 1, 'Exactly one canonical user message, without automatic replay');
  assert.ok(userMessages()[0].data.content.some(block => block.type === 'text' && block.text === fixture));
  assert.equal(fixtureMessages().length, 1, 'Exactly one fixture admission, including across all message source kinds');
  assert.equal(source.sessionId, sessionId);
  console.log('Runtime restart smoke passed: offline notSent, stable client/session, native recovery, one explicit retry, no external model.');
} finally {
  source?.dispose(); reference?.release();
  if (graph) await bounded(graph.dispose(), 2000).catch(() => {});
  await stopOwned();
  for (const child of supervisors) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  model.closeAllConnections(); await new Promise(done => model.close(done));
  for (const timer of timers) clearTimeout(timer);
  const target = resolve(temporary);
  assert.equal(dirname(target), resolve(tmpdir())); assert.ok(basename(target).startsWith('dsh-companion-runtime-restart-'));
  await rm(target, { recursive: true, force: true });
}
