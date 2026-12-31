#!/usr/bin/env node
/** Explicit keyless regression: real isolated payload, canonical fork, and local gated model. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { payload: { type: 'string' } }, strict: true });
if (!values.payload) throw new Error('Usage: smoke-fork-inbox-isolation.mjs --payload <existing-verified-payload>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'dsh-companion-fork-inbox-'));
const deadline = Date.now() + 90_000;
const timers = new Set();
const bounded = promise => new Promise((resolveWait, reject) => {
  const timer = setTimeout(() => reject(new Error('Fork inbox smoke exceeded its 90 second deadline')), Math.max(1, deadline - Date.now()));
  timer.unref(); timers.add(timer);
  Promise.resolve(promise).then(resolveWait, reject).finally(() => { clearTimeout(timer); timers.delete(timer); });
});
const pause = () => bounded(new Promise(done => setTimeout(done, 50)));
const until = async predicate => { while (!predicate()) await pause(); };
const FIRST = 'FORK_SMOKE_INITIAL';
const ZIP = 'FORK_SMOKE_QUEUED_ZIP';
const BRANCH = 'FORK_SMOKE_BRANCH_ONLY';
const requests = [];
let releaseFirst;
let supervisor, state, graph, source, branch;
const references = [];
// Only loopback is contacted. No adapter credentials or external model service are used.
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.headers.authorization, undefined, 'Mock must never receive credentials');
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'fork-smoke' }] })); return;
    }
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body); requests.push(parsed);
    const users = parsed.messages.filter(message => message.role === 'user');
    const last = users.map(message => JSON.stringify(message.content)).findLast(content => [FIRST, ZIP, BRANCH].some(token => content.includes(token))) ?? '';
    if (last.includes(FIRST) && !releaseFirst) await bounded(new Promise(done => { releaseFirst = done; }));
    else if (last.includes(ZIP) && !last.includes(BRANCH)) await bounded(new Promise(done => response.once('close', done)));
    if (response.destroyed) return;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: 'fork-smoke', object: 'chat.completion.chunk', created: 1, model: 'fork-smoke', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    chunk({ role: 'assistant', content: 'Deterministic smoke response.' }); chunk({}, 'stop');
    response.end('data: [DONE]\n\n');
  } catch (error) { response.destroy(error); }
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
  source = await bounded(DshClient.connect(cookie, temporary, sink({}), undefined, clientModule, origin));
  const settings = await bounded(source.createProviderInstance('openai-compatible', { displayName: 'Isolated fork smoke', enabled: true,
    baseURL: `http://127.0.0.1:${model.address().port}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: 'fork-smoke', contextWindow: 131072, maxTokens: 4096 }],
  }));
  const provider = settings.providers.find(item => item.name === 'Isolated fork smoke'); assert.ok(provider);
  await bounded(awaitSmokeRoute(graph, source, { provider: provider.id, model: 'fork-smoke' }));
  await bounded(source.selectModel({ provider: provider.id, model: 'fork-smoke' }));
  await bounded(source.prompt(FIRST, 'initial'));
  await until(() => typeof releaseFirst === 'function');
  const initialTitle = await bounded(graph.remote.session.rename({ sessionId: source.sessionId, title: 'Cookbook before cut' }));
  assert.equal(initialTitle.ok, true);
  const sourceReference = graph.sessions.retain(source.sessionId, { source: 'controllerOperation' }); references.push(sourceReference);
  const sourceBinding = await bounded(sourceReference.ready);
  await bounded(source.prompt(ZIP, 'queued'));
  await until(() => sourceBinding.session.projections.faceOf('inbox').getSnapshot()['next-turn'].length === 1);
  releaseFirst();
  let cut;
  await until(() => { cut = sourceBinding.eventSource.getSnapshot().entries.find(entry => entry.event.type === 'turn/end')?.event.seq; return cut !== undefined && source.canForkAt(cut); });
  // The parent's automatic second request remains gated while the child is exercised.
  await until(() => requests.some(request => request.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(ZIP))));
  const laterTitle = await bounded(graph.remote.session.rename({ sessionId: source.sessionId, title: 'PHP after cut' }));
  assert.equal(laterTitle.ok, true);
  assert.equal(await bounded(source.forkTitleAt(cut)), 'Cookbook before cut', 'Fork label uses the historical title, not a later rename');
  console.log('Historical fork title stayed pinned across a later source rename');
  const childId = await bounded(source.forkAt(cut));
  // The fork was created by another SDK graph; refresh this observer's canonical roster before retaining it.
  await bounded(graph.sessions.refresh());
  const childReference = graph.sessions.retain(childId, { source: 'controllerOperation' }); references.push(childReference);
  const childBinding = await bounded(childReference.ready);
  const inbox = () => childBinding.session.projections.faceOf('inbox').getSnapshot();
  await until(() => inbox()['next-turn'].length === 1);
  assert.equal(childBinding.session.getSnapshot().running, false);
  const inheritedId = inbox()['next-turn'][0].id;
  const seed = childBinding.eventSource.getSnapshot().entries.filter(entry => entry.event.seq <= cut);
  assert.ok(JSON.stringify(seed).includes(ZIP));
  console.log('Fork observation cursors:', JSON.stringify({ cut, tail: childBinding.eventSource.getSnapshot().entries.at(-1)?.event.seq, inbox: childBinding.session.projections.seqOf('inbox') }));
  const sourceBefore = JSON.stringify(sourceBinding.eventSource.getSnapshot().entries);
  await bounded(source.prepareForkChild(childId, cut));
  // The observer owns a separate WS connection. The writer's acknowledgement
  // does not order delivery of the observer's event and projection streams.
  await until(() => {
    const splice = childBinding.eventSource.getSnapshot().entries.find(entry => entry.event.seq > cut
      && entry.event.type === 'agent/inbox/spliced' && entry.event.data.removedCount > 0);
    return splice !== undefined && childBinding.session.projections.seqOf('inbox') >= splice.event.seq;
  });
  console.log('Inherited child inbox removed without changing the source');
  assert.deepEqual(inbox()['next-turn'], []); assert.deepEqual(inbox()['next-step'], []);
  assert.equal(JSON.stringify(sourceBinding.eventSource.getSnapshot().entries), sourceBefore, 'Preparation must not mutate source');
  assert.deepEqual(childBinding.eventSource.getSnapshot().entries.filter(entry => entry.event.seq <= cut), seed, 'Inherited history remains immutable');
  assert.ok(childBinding.eventSource.getSnapshot().entries.some(entry => entry.event.seq > cut && entry.event.type === 'agent/inbox/spliced' && entry.event.data.removedCount > 0));
  await bounded(source.prepareForkChild(childId, cut)); // Durable retry is idempotent.
  branch = await bounded(DshClient.connect(cookie, temporary, sink({}), childId, clientModule, origin));
  await bounded(branch.prompt(BRANCH, 'branch'));
  await until(() => childBinding.eventSource.getSnapshot().entries.some(entry => entry.event.seq > cut && entry.event.type === 'turn/end'));
  const ownUsers = childBinding.eventSource.getSnapshot().entries.filter(entry => entry.event.seq > cut && entry.event.type === 'user/message' && entry.event.data.source?.kind === 'user');
  assert.equal(ownUsers.length, 1); assert.ok(JSON.stringify(ownUsers[0]).includes(BRANCH)); assert.ok(!JSON.stringify(ownUsers).includes(ZIP));
  assert.ok(![...inbox()['next-turn'], ...inbox()['next-step']].some(item => item.id === inheritedId));
  assert.ok(requests.some(request => request.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(BRANCH))), 'Branch reaches the real model adapter');
  console.log('Isolated real-runtime fork inbox regression passed (no credentials, no external model requests).');
} finally {
  releaseFirst?.(); branch?.dispose(); source?.dispose();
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
  assert.equal(dirname(temporary), tmpdir()); assert.ok(basename(temporary).startsWith('dsh-companion-fork-inbox-'));
  await rm(temporary, { recursive: true, force: true });
}
