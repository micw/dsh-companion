#!/usr/bin/env node
/** Keyless real-runtime smoke: an idle root can still own live background work. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { payload: { type: 'string' }, subagent: { type: 'boolean' } } });
if (!values.payload) throw new Error('Usage: smoke-background-activity.mjs --payload <existing-verified-payload> [--subagent]');
if (process.platform === 'win32') throw new Error('The background bash smoke requires a POSIX payload');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const prefix = 'dsh-companion-background-';
const temporary = await mkdtemp(join(tmpdir(), prefix));
const workspace = join(temporary, 'workspace');
const modelId = 'background-smoke';
const bashPrompt = 'BACKGROUND_SMOKE_COMMAND';
const agentPrompt = 'BACKGROUND_SMOKE_DELEGATE';
const childPrompt = 'BACKGROUND_SMOKE_CHILD';
// Only fixed tool arguments, never content from the request. Both gates also expire independently of Node.
const command = `wait_for_gate() {
  for ((i=0; i<600; i++)); do
    if [[ -f "$1" ]]; then return 0; fi
    sleep 0.1 || exit 1
  done
  exit 1
}
printf 'smoke-first\\n'
wait_for_gate emit
printf 'smoke-second\\n'
wait_for_gate finish`;
const calls = new Map([
  [bashPrompt, { name: 'bash', args: { description: 'Print two gated smoke markers', command, run_in_background: true } }],
  [agentPrompt, { name: 'subagent', args: { description: 'Wait for smoke release', name: 'smoke-child', prompt: childPrompt } }],
]);
let supervisor, state, graph, browser, client, reference, unwatch, releaseChild;
let phase = 'starting isolated runtime';
const failure = new AbortController();
const fail = error => failure.abort(error);
const deadline = setTimeout(() => fail(new Error(`Background activity smoke timed out: ${phase}`)), 120_000);
const interrupt = () => fail(new Error('Background activity smoke interrupted'));
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
async function bounded(promise) {
  const { signal } = failure;
  signal.throwIfAborted();
  let rejectWait;
  const aborted = new Promise((_, reject) => { rejectWait = () => reject(signal.reason); });
  signal.addEventListener('abort', rejectWait, { once: true });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', rejectWait); }
}
async function until(description, predicate) {
  phase = description;
  const expires = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() >= expires) throw new Error(`Timed out waiting for ${description}`);
    await bounded(pause(50));
  }
  failure.signal.throwIfAborted();
}

const issued = new Set();
const model = createServer(async (request, response) => {
  try {
    assert.ok(!request.headers.authorization, 'Loopback model must not receive credentials');
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: modelId }] })); return;
    }
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of request) { body += chunk; assert.ok(body.length <= 4_000_000); }
    const { messages, tools } = JSON.parse(body);
    // Title and discovery calls cannot issue tools. Parent tool-call arguments are not child prompts.
    const user = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content));
    const has = marker => user.some(content => content?.includes(marker));
    let tool;
    if (Array.isArray(tools) && tools.length) {
      if (has(childPrompt) && issued.has(agentPrompt)) {
        await bounded(new Promise(done => { releaseChild = done; }));
      } else {
        const prompt = [bashPrompt, ...(values.subagent ? [agentPrompt] : [])].find(has);
        if (prompt && !issued.has(prompt)) {
          tool = calls.get(prompt);
          const schema = tools.find(item => item.function?.name === tool.name)?.function;
          assert.ok(schema, `Expected the runtime to advertise ${tool.name}`);
          if (tool.name === 'bash') assert.ok(schema.parameters.properties.run_in_background);
          issued.add(prompt);
        }
      }
    }
    if (response.destroyed) return;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: modelId,
      object: 'chat.completion.chunk', created: 1, model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (tool) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_smoke_${tool.name}`, type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] });
      chunk({}, 'tool_calls');
    } else { chunk({ role: 'assistant', content: 'Smoke response complete.' }); chunk({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  } catch (error) { fail(error); response.destroy(); }
});
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const control = (path, method, timeout) => fetch(new URL(path, state.controlOrigin), { method, redirect: 'error',
  headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(timeout) });
const gate = name => writeFile(join(workspace, name), '', { mode: 0o600 });
try {
  const modelPort = await listen(model);
  const probe = createServer();
  const port = await listen(probe); await new Promise(done => probe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const clientModule = join(temporary, 'client-runtime.cjs');
  await copyFile(join(payload, 'client-runtime.js'), clientModule);
  await mkdir(workspace, { mode: 0o700 });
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
    args: [...manifest.launch.args, '--port', String(port)], cwd: workspace, origin,
    environment: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, clientModule, runtimeId: 'source' }), { mode: 0o600 });
  // No caller profile, provider keys, DSH ownership variables or shell startup overrides.
  supervisor = spawn(process.execPath, [join(payload, 'supervisor.mjs'), configFile], {
    cwd: workspace, detached: true, stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: temporary, TMPDIR: temporary, LANG: 'C.UTF-8', ELECTRON_RUN_AS_NODE: '1' },
  });
  supervisor.once('error', fail);
  supervisor.once('exit', () => fail(new Error(`Isolated supervisor exited: ${phase}`)));
  while (state?.runtime.state !== 'ready') {
    try {
      const candidate = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(candidate.supervisorPid, supervisor.pid);
      assert.equal(candidate.runtime.origin, origin);
      assert.match(candidate.controlOrigin, /^http:\/\/127\.0\.0\.1:\d+$/u);
      state = candidate;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (state?.runtime.state !== 'ready') await bounded(pause(50));
  }
  const bootstrap = await bounded(control('/v1/bootstrap', 'GET', 10_000));
  assert.ok(bootstrap.ok);
  const launch = new URL((await bounded(bootstrap.json())).launchUrl); assert.equal(launch.origin, origin);
  const exchange = await bounded(fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }));
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]; assert.ok(cookie);
  const sdk = await import(pathToFileURL(clientModule).href);
  const Client = sdk.DshWebClient ?? sdk.default?.DshWebClient;
  graph = await bounded(Client.connect({ origin, cookie }));
  const compiled = await import(pathToFileURL(join(root, 'vscode/out/dshClient.js')).href);
  const DshClient = compiled.DshClient ?? compiled.default?.DshClient;
  const Browser = compiled.DshSessionBrowser ?? compiled.default?.DshSessionBrowser;
  assert.equal(typeof DshClient.prototype.watchJobOutput, 'function', 'Use freshly compiled Companion client output');
  const sink = handlers => new Proxy(handlers, { get: (target, key) => target[key] ?? (() => {}) });
  client = await bounded(DshClient.connect(cookie, workspace, sink({}), undefined, clientModule, origin));
  const settings = await bounded(client.createProviderInstance('openai-compatible', { displayName: 'Isolated background smoke', enabled: true,
    baseURL: `http://127.0.0.1:${modelPort}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: modelId, contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text'] }] }));
  const provider = settings.providers.find(item => item.name === 'Isolated background smoke'); assert.ok(provider);
  client.dispose(); client = undefined;
  browser = await bounded(Browser.connect(cookie, clientModule, () => {}, origin));
  for (const prompt of [bashPrompt, ...(values.subagent ? [agentPrompt] : [])]) {
    const isCommand = prompt === bashPrompt;
    const tool = calls.get(prompt).name;
    phase = `creating ${tool} root`;
    const id = await bounded(graph.sessions.create({ sessionId: randomUUID(), cwd: workspace }));
    reference = graph.sessions.retain(id, { source: 'controllerOperation' });
    const binding = await bounded(reference.ready);
    const row = () => browser.snapshot().sessions.find(item => item.sessionId === id);
    let items = [], running, ready;
    client = await bounded(DshClient.connect(cookie, workspace, sink({
      backgroundActivity(value) { items = value; }, running(value) { running = value; },
      backendConnection(snapshot) { ready = snapshot.ready; },
    }), id, clientModule, origin));
    await until(`${tool} client readiness`, () => ready);
    await bounded(awaitSmokeRoute(graph, client, { provider: provider.id, model: modelId }));
    await bounded(client.selectModel({ provider: provider.id, model: modelId }));
    await bounded(client.prompt(prompt, `smoke-${tool}`));
    const end = () => binding.eventSource.getSnapshot().entries.find(entry => entry.event.type === 'turn/end')?.event;
    await until(`${tool} root turn/end`, end);
    assert.equal(end().data.reason.kind, 'completed');
    assert.ok(issued.has(prompt), `Expected a ${tool} call`);
    const active = () => items.find(item => item.kind === (isCommand ? 'command' : 'agent'));
    const idleWithWork = () => running === false && row()?.running === false && row().backgroundRunning === true;
    try {
      await until(`${tool} activity after root became idle`, () => idleWithWork() && active());
    } catch (error) {
      // The isolated loopback model emits only fixed fixture tools and commands.
      const toolResults = binding.eventSource.getSnapshot().entries
        .map(entry => entry.event)
        .filter(event => event.type === 'tool/result' &&
          (event.data.message.toolCallId ?? event.data.message.source?.callId) === `call_smoke_${tool}`)
        .map(event => ({ isError: event.data.message.isError, errorCode: event.data.error?.code,
          text: event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 1000) }));
      let nativeJobs;
      try {
        const signal = AbortSignal.timeout(2500);
        for await (const frame of graph.remote.job.list({ sessionId: id }, signal)) {
          if (frame?.type !== 'rows') continue;
          nativeJobs = frame.jobs.map(job => ({ kind: job.kind, status: job.status }));
          break;
        }
      } catch (jobError) { nativeJobs = { unavailable: jobError.name }; }
      console.error('Background observation:', { tool, running, listed: !!row(), listRunning: row()?.running,
        backgroundRunning: row()?.backgroundRunning, kinds: items.map(item => item.kind), childWaiting: !!releaseChild, toolResults, nativeJobs });
      throw error;
    }
    const item = active();
    assert.ok(item.id && item.label.trim());
    assert.equal(item.status, 'running');
    if (isCommand) {
      assert.equal(item.canFollow, true);
      let output = '';
      unwatch = client.watchJobOutput(item.id, text => { output = text; });
      assert.equal(typeof unwatch, 'function');
      await until('first command output after turn/end', () => output.includes('smoke-first'));
      assert.ok(!output.includes('smoke-second'));
      await gate('emit');
      await until('live command output update', () => output.includes('smoke-second'));
      assert.match(output, /smoke-first[\s\S]*smoke-second/u, 'Follow must return cumulative text');
      assert.equal(active()?.id, item.id); assert.ok(idleWithWork());
      unwatch(); unwatch = undefined;
      await gate('finish');
    } else {
      await until('child loopback request', () => releaseChild);
      assert.ok(idleWithWork()); releaseChild();
    }
    await until(`${tool} background state cleared`, () => !active() && row() && !row().backgroundRunning);
    console.log(`Background ${tool} smoke passed: idle root, live activity, ${isCommand ? 'cumulative output, ' : ''}completion.`);
    reference.release(); reference = undefined;
    client.dispose(); client = undefined;
  }
  // Exercise the same projection, typed actions and user commands as the VS Code panel.
  let goal;
  const watch = sessionId => bounded(DshClient.connect(cookie, workspace,
    sink({ goalActivity: value => { goal = value; } }), sessionId, clientModule, origin));
  client = await watch();
  await bounded(awaitSmokeRoute(graph, client, { provider: provider.id, model: modelId }));
  await bounded(client.selectModel({ provider: provider.id, model: modelId }));
  const created = await bounded(client.executeGoalCommand('/goal Local activity smoke'));
  assert.equal(created.kind, 'success');
  await until('armed goal', () => goal?.phase === 'active' && goal.activation === 'armed');
  const sessionId = client.sessionId;
  const id = goal.id;
  const update = (action, objective) => bounded(client.updateGoal({ id, revision: goal.revision, action, objective }));
  await update('pause');
  await until('paused goal', () => goal?.phase === 'paused');
  await update('edit', 'Revised smoke objective');
  await until('edited goal', () => goal?.objective === 'Revised smoke objective');
  client.dispose(); goal = undefined;
  client = await watch(sessionId);
  await until('restored paused goal', () => goal?.phase === 'paused' && goal.id === id);
  await update('resume');
  await until('rearmed goal', () => goal?.phase === 'active' && goal.activation === 'armed');
  await update('clear');
  await until('cleared goal', () => goal === null);
  console.log('Goal activity smoke passed: create, pause, edit, restore, resume, clear.');
} finally {
  clearTimeout(deadline);
  releaseChild?.();
  await Promise.allSettled([gate('emit'), gate('finish')]);
  unwatch?.(); client?.dispose(); reference?.release();
  await Promise.race([Promise.allSettled([browser?.dispose(), graph?.dispose()]), pause(2000, undefined, { ref: false })]);
  if (state) await control('/v1/stop', 'POST', 3000).catch(() => {});
  if (supervisor?.pid && supervisor.exitCode === null && supervisor.signalCode === null) {
    if (!state) supervisor.kill('SIGTERM');
    await Promise.race([once(supervisor, 'exit'), pause(12_000, undefined, { ref: false })]);
    if (supervisor.exitCode === null && supervisor.signalCode === null) {
      // Supervisor and runtime each own a detached process group.
      for (const pid of [state?.runtime.pid, supervisor.pid]) {
        if (!Number.isSafeInteger(pid) || pid <= 1) continue;
        try { process.kill(-pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
  }
  model.closeAllConnections(); await new Promise(done => model.close(done));
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
  const target = resolve(temporary);
  assert.equal(dirname(target), resolve(tmpdir())); assert.ok(basename(target).startsWith(prefix));
  await rm(target, { recursive: true, force: true, maxRetries: 3 });
}
