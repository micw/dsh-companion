#!/usr/bin/env node
/** Explicit keyless regression: real isolated payload, canonical steering, and local gated model. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runtimeSmokeTurnFailure } from './smoke-runtime-failure.mjs';

const { values } = parseArgs({ options: { payload: { type: 'string' } }, strict: true });
if (!values.payload) throw new Error('Usage: smoke-steering-runtime.mjs --payload <existing-verified-payload>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'dsh-companion-steering-'));
const deadline = Date.now() + 90_000;
const timers = new Set();
const bounded = promise => new Promise((resolveWait, reject) => {
  const timer = setTimeout(() => reject(new Error('Steering smoke exceeded its 90 second deadline')), Math.max(1, deadline - Date.now()));
  timer.unref(); timers.add(timer);
  Promise.resolve(promise).then(resolveWait, reject).finally(() => { clearTimeout(timer); timers.delete(timer); });
});
const pause = () => bounded(new Promise(done => setTimeout(done, 50)));
const until = async predicate => { while (!predicate()) { if (mockError) throw mockError; await pause(); } };
const FIRST = 'STEERING_SMOKE_INITIAL';
const STEER = 'STEERING_SMOKE_HUMAN';
const requests = [];
let releaseFirst, releaseSecond, mockError;
let supervisor, state, graph, source, restored;
const references = [];
const liveCommits = [], restoredHistory = [], queues = [];
// Only the external model is mocked; the agent, tool, Inbox, SDK and persistence are real.
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.headers.authorization, undefined, 'Mock must never receive credentials');
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'steering-smoke' }] })); return;
    }
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    // Model discovery/title requests are not agent turns and must not consume a gate.
    const isTurn = Array.isArray(parsed.tools) && parsed.tools.some(item => item.function?.name === 'glob')
      && parsed.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(FIRST));
    let tool;
    if (isTurn) {
      requests.push(parsed);
      console.log('Agent request structure:', JSON.stringify({ step: requests.length, messages: parsed.messages.map(message => ({ role: message.role, initial: JSON.stringify(message.content).includes(FIRST), steering: JSON.stringify(message.content).includes(STEER), toolCalls: message.tool_calls?.map(call => call.function?.name) })) }));
      assert.ok(requests.length <= 2, 'Only two real agent steps are expected');
      if (requests.length === 1) {
        tool = parsed.tools?.find(item => item.function?.name === 'glob');
        assert.ok(tool, 'Runtime must advertise the harmless glob tool');
        await bounded(new Promise(done => { releaseFirst = done; }));
      } else {
        assert.ok(JSON.stringify(parsed.messages).includes(STEER), 'Consumed steering must reach the second model step');
        assert.ok(parsed.messages.some(message => message.role === 'tool'), 'Real tool result must precede the second step');
        await bounded(new Promise(done => { releaseSecond = done; }));
      }
    }
    if (response.destroyed) return;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: 'steering-smoke', object: 'chat.completion.chunk', created: 1, model: 'steering-smoke', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (tool) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_steering_noop_0001', type: 'function', function: { name: tool.function.name, arguments: JSON.stringify({ pattern: 'steering-smoke-no-match.txt' }) } }] });
      chunk({}, 'tool_calls');
    } else { chunk({ role: 'assistant', content: 'Deterministic smoke response.' }); chunk({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  } catch (error) { mockError = error; response.destroy(); }
});
const sink = overrides => new Proxy(overrides, { get: (target, key) => target[key] ?? (() => {}) });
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
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-dsh-companion', private: true, dependencies: {}, dsh: { profile: {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...(manifest.launch.profileBundles ?? [])], patchReload: 'startup',
  } } }), { mode: 0o600 });
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n', { mode: 0o600 });
  const stateFile = join(temporary, 'runtime.json');
  const configFile = join(temporary, 'supervisor-config.json');
  await writeFile(configFile, JSON.stringify({ version: 1, stateFile, command: join(payload, manifest.launch.executable),
    args: [...manifest.launch.args, '--port', String(port)], cwd: temporary, origin,
    environment: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, clientModule, runtimeId: 'source',
  }), { mode: 0o600 });
  // Do not inherit launch credentials. The existing payload is executed read-only, never installed.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|TMPDIR|TEMP|TMP|LANG|LC_.*|SYSTEMROOT)$/u.test(key)));
  supervisor = spawn(process.execPath, [join(payload, 'supervisor.mjs'), configFile], {
    cwd: temporary, env: { ...environment, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'inherit'], detached: process.platform !== 'win32',
  });
  while (!state) {
    if (supervisor.exitCode !== null) throw new Error('Isolated supervisor exited before readiness');
    try { const candidate = JSON.parse(await readFile(stateFile, 'utf8')); if (candidate.runtime?.state === 'ready') state = candidate; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!state) await pause();
  }
  console.log('Isolated runtime ready');
  assert.equal(state.runtime.origin, origin);
  const bootstrap = await bounded(fetch(new URL('/v1/bootstrap', state.controlOrigin), { headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(10_000) }));
  assert.equal(bootstrap.ok, true);
  const launch = new URL((await bootstrap.json()).launchUrl); assert.equal(launch.origin, origin);
  const exchange = await bounded(fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }));
  assert.equal(exchange.status, 303); const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]; assert.ok(cookie);
  const module = await import(pathToFileURL(clientModule).href);
  const Client = module.DshWebClient ?? module.default?.DshWebClient;
  graph = await bounded(Client.connect({ origin, cookie }));
  const compiled = await import(pathToFileURL(join(root, 'vscode/out/dshClient.js')).href);
  const DshClient = compiled.DshClient ?? compiled.default?.DshClient;
  source = await bounded(DshClient.connect(cookie, temporary, sink({ userCommitted: (...args) => liveCommits.push(args), queue: items => queues.push(items) }), undefined, clientModule, origin));
  const settings = await bounded(source.createProviderInstance('openai-compatible', { displayName: 'Isolated steering smoke', enabled: true,
    baseURL: `http://127.0.0.1:${model.address().port}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: 'steering-smoke', contextWindow: 131072, maxTokens: 4096 }],
  }));
  const provider = settings.providers.find(item => item.name === 'Isolated steering smoke'); assert.ok(provider);
  await bounded(awaitSmokeRoute(graph, source, { provider: provider.id, model: 'steering-smoke' }));
  await bounded(source.selectModel({ provider: provider.id, model: 'steering-smoke' }));
  await bounded(source.prompt(FIRST, 'initial', 'queue'));
  await until(() => typeof releaseFirst === 'function');
  const sessionId = source.sessionId;
  const reference = graph.sessions.retain(sessionId, { source: 'controllerOperation' }); references.push(reference);
  const binding = await bounded(reference.ready);
  const events = () => binding.eventSource.getSnapshot().entries.map(entry => entry.event);
  const inbox = () => binding.session.projections.faceOf('inbox').getSnapshot();
  await bounded(source.prompt(STEER, 'steering', 'steer'));
  let item;
  await until(() => { item = inbox()['next-step'].find(message => JSON.stringify(message.content).includes(STEER)); return !!item; });
  const id = item.id; assert.equal(typeof id, 'string'); assert.ok(id.length > 0);
  await until(() => queues.some(items => items.some(message => message.id === id && message.sourceKind === 'user' && message.placement === 'steering')));
  assert.equal(binding.session.getSnapshot().running, true);
  console.log('Confirmed canonical human steering Inbox placement during the first model step');
  releaseFirst();
  await until(() => typeof releaseSecond === 'function');
  await until(() => liveCommits.some(args => args[1] === STEER && args[6] === id));
  const liveCommit = liveCommits.find(args => args[6] === id);
  console.log('Consumed steering placement:', JSON.stringify({ turn: liveCommit[3], step: liveCommit[4], beforeTurnEnd: !events().some(event => event.type === 'turn/end') }));
  const canonical = events().find(event => event.type === 'user/message' && event.data.id === id);
  assert.ok(canonical, 'Production SDK event source must expose the consumed user/message');
  assert.equal(canonical.data.source.kind, 'user');
  assert.ok(!inbox()['next-step'].some(message => message.id === id), 'Steering must be consumed, not merely admitted');
  assert.equal(binding.session.getSnapshot().running, true);
  assert.ok(!events().some(event => event.type === 'turn/end'), 'Live commitment must precede turn settlement');
  restored = await bounded(DshClient.connect(cookie, temporary, sink({ history: (...args) => restoredHistory.push(args) }), sessionId, clientModule, origin));
  await until(() => restoredHistory.some(args => args[0] === 'user' && args[1] === STEER && args[6] === id));
  assert.equal(binding.session.getSnapshot().running, true);
  assert.ok(!events().some(event => event.type === 'turn/end'), 'Fresh restore must expose the consumed prompt during the running turn');
  assert.equal(liveCommits.filter(args => args[6] === id).length, 1);
  assert.equal(restoredHistory.filter(args => args[6] === id).length, 1);
  releaseSecond();
  await until(() => events().some(event => event.type === 'turn/end'));
  assert.equal(runtimeSmokeTurnFailure(events()), undefined, 'Isolated steering turn must finish successfully');
  assert.equal(requests.length, 2);
  assert.equal(liveCommits.filter(args => args[6] === id).length, 1, 'Turn settlement must not duplicate steering commitment');
  console.log('Isolated real-runtime steering regression passed (confirmed Inbox placement, consumed user/message ID live and restored before turn end; no credentials or external model).');
} finally {
  releaseFirst?.(); releaseSecond?.(); restored?.dispose(); source?.dispose();
  for (const reference of references) reference.release();
  if (graph) await Promise.race([graph.dispose(), new Promise(done => setTimeout(done, 2000))]);
  if (state) await fetch(new URL('/v1/stop', state.controlOrigin), { method: 'POST', headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  if (supervisor && supervisor.exitCode === null) {
    await Promise.race([new Promise(done => supervisor.once('exit', done)), new Promise(done => setTimeout(done, 2000))]);
    if (supervisor.exitCode === null) {
      try { if (process.platform !== 'win32') process.kill(-supervisor.pid, 'SIGKILL'); else supervisor.kill('SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
  model.closeAllConnections(); await new Promise(done => model.close(done));
  for (const timer of timers) clearTimeout(timer);
  assert.equal(dirname(temporary), tmpdir()); assert.ok(basename(temporary).startsWith('dsh-companion-steering-'));
  await rm(temporary, { recursive: true, force: true });
}
