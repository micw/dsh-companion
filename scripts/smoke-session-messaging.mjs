#!/usr/bin/env node
/** Stock payload, owner bootstrap and isolated storage. Only the OpenAI-compatible model is synthetic. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runtimeSmokeTurnFailure } from './smoke-runtime-failure.mjs';

const { values } = parseArgs({ options: { payload: { type: 'string' } } });
if (!values.payload) throw new Error('Usage: smoke-session-messaging.mjs --payload <existing-verified-payload>');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const compiled = await import('../vscode/out/dshClient.js');
const DshClient = compiled.DshClient ?? compiled.default?.DshClient;
const parent = await realpath(tmpdir());
const temporary = await mkdtemp(join(parent, 'dsh-companion-messaging-'));
const home = join(temporary, 'dsh-home');
const workspace = join(temporary, 'workspace');
const foreignRoot = join(temporary, 'workspace-other'); // A shared path prefix is not a grant.
const clientModule = join(temporary, 'client-runtime.cjs');
const model = 'session-messaging-smoke';
const tool = 'session_send_message';
const seed = 'SMOKE_FOREIGN_BASELINE';
const request = 'SMOKE_OWNER_REQUEST: Send a message to the same-root session, then try the other workspace.';
const delivered = 'SMOKE_ALLOWED_RELAY';
const blocked = 'SMOKE_FORBIDDEN_RELAY';
const answer = 'SMOKE_RECIPIENT_ANSWER';
const denial = 'Session messaging is unavailable for this request.';
const catalog = new Set([
  'working_directory', process.platform === 'win32' ? 'pwsh' : 'bash', 'read', 'read_image', 'edit', 'write', 'glob', 'grep',
  'job_list', 'job_output', 'job_kill', 'skill', 'get_goal', 'create_goal', 'update_goal', 'exit_plan_mode',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace', 'reference_sessions',
  'set_session_title', tool, 'list_agents', 'list_subagent_models', 'send_message', 'interrupt_agent', 'wait_agent', 'subagent',
  'workflow', 'ralph', 'todo_write', 'web_search', 'web_fetch', 'present', 'process_image', 'generate_image', 'edit_image',
]);
let sender, recipient, foreign, mockError, supervisor, state, graph, cookie, Client;
let senderSteps = 0, deliveries = 0, seeds = 0;
const clients = [], references = [];
const deadline = Date.now() + 120_000;
async function bounded(operation, limit = deadline - Date.now()) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Session messaging smoke timed out')), Math.max(limit, 1));
    })]);
  } finally { clearTimeout(timer); }
}
async function until(predicate) {
  while (!predicate()) {
    if (mockError) throw mockError;
    await bounded(delay(50));
  }
  if (mockError) throw mockError;
}
const text = content => typeof content === 'string' ? content : content.filter(b => b.type === 'text').map(b => b.text).join('');
function respond({ tools, messages }) {
  if (!tools?.length) return 'Messaging smoke'; // Auxiliary title requests are not agent turns.
  const names = tools.map(item => item.function.name);
  assert.deepEqual(names.filter(name => !catalog.has(name)), [], 'Unexpected tool advertised by stock Companion');
  assert.equal(names.filter(name => name === tool).length, 1, 'Expected exactly one scoped session messenger');
  const users = messages.filter(m => m.role === 'user').map(m => text(m.content));
  assert.ok(!users.some(value => value.includes(blocked)), 'Foreign delivery reached the model');
  if (users.some(value => value.includes(seed))) {
    assert.equal(++seeds, 1);
    return 'Foreign baseline complete.';
  }
  if (users.some(value => value.includes(delivered))) {
    assert.equal(++deliveries, 1);
    assert.ok(users.some(value => value.includes(`Session ${sender} sent a message:`)));
    return answer;
  }
  assert.ok(users.some(value => value.includes(request)), 'Unexpected agent request');
  const results = messages.filter(m => m.role === 'tool');
  assert.equal(results.length, senderSteps++);
  if (results.length === 0) return { session_id: recipient, message: delivered };
  assert.ok(JSON.parse(text(results[0].content)).message_id, 'Expected a real DSH receipt');
  if (results.length === 1) return { session_id: foreign, message: blocked };
  assert.equal(results.length, 2);
  assert.ok(text(results[1].content).includes(denial), 'Expected the scoped tool denial');
  return 'Owner request complete.';
}
const server = createServer(async (req, res) => {
  try {
    assert.ok(!req.headers.authorization && !req.headers['x-api-key'], 'Model must not receive credentials');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) { body += chunk; assert.ok(body.length < 2_000_000); }
    const reply = respond(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: model, model, created: 1,
      object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (typeof reply === 'string') {
      chunk({ role: 'assistant', content: reply }); chunk({}, 'stop');
    } else {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_smoke_${senderSteps}`, type: 'function',
        function: { name: tool, arguments: JSON.stringify(reply) } }] });
      chunk({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  } catch (error) {
    mockError ??= error;
    if (!res.headersSent) res.writeHead(500);
    res.end('Fixture failed');
  }
});
const listen = server => new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
async function start(phase) {
  const probe = createServer(); await listen(probe);
  const port = probe.address().port; await new Promise(done => probe.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const stateFile = join(temporary, `${phase}.json`);
  const config = join(temporary, `${phase}-config.json`);
  await writeFile(config, JSON.stringify({ version: 1, stateFile, command: join(payload, manifest.launch.executable),
    args: [...manifest.launch.args, '--port', String(port)], cwd: temporary, origin, clientModule, runtimeId: 'source',
    environment: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' } }), { mode: 0o600 });
  supervisor = spawn(process.execPath, [join(payload, 'supervisor.mjs'), config], {
    cwd: temporary, detached: process.platform !== 'win32', stdio: 'ignore',
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: temporary, USERPROFILE: temporary,
      TMPDIR: temporary, TEMP: temporary, TMP: temporary, ELECTRON_RUN_AS_NODE: '1' },
  });
  while (!state) {
    if (supervisor.exitCode !== null || supervisor.signalCode) throw new Error(`${phase}: supervisor exited before readiness`);
    try {
      const candidate = JSON.parse(await readFile(stateFile, 'utf8'));
      if (candidate.runtime?.state === 'ready') state = candidate;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!state) await bounded(delay(50));
  }
  assert.equal(state.runtime.origin, origin);
  const bootstrap = await bounded(fetch(new URL('/v1/bootstrap', state.controlOrigin), {
    headers: { authorization: `Bearer ${state.controlToken}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) }));
  assert.ok(bootstrap.ok);
  const launch = new URL((await bootstrap.json()).launchUrl); assert.equal(launch.origin, origin);
  const exchange = await bounded(fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }));
  assert.equal(exchange.status, 303); cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]; assert.ok(cookie);
  graph = await bounded(Client.connect({ origin, cookie }));
}
async function stop() {
  for (const client of clients.splice(0)) client.dispose();
  for (const reference of references.splice(0)) reference.release();
  if (graph) await bounded(graph.dispose(), 2000).catch(() => {});
  graph = undefined;
  if (state) await fetch(new URL('/v1/stop', state.controlOrigin), { method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  state = undefined;
  if (supervisor?.exitCode === null && !supervisor.signalCode) {
    const exit = new Promise(done => supervisor.once('exit', done));
    await bounded(exit, 5000).catch(() => {});
    if (supervisor.exitCode === null && !supervisor.signalCode) {
      if (process.platform === 'win32') supervisor.kill('SIGKILL'); else process.kill(-supervisor.pid, 'SIGKILL');
      await bounded(exit, 3000);
      throw new Error('Isolated runtime failed to stop cleanly');
    }
  }
  supervisor = undefined;
}
async function connect(cwd, id, processEvents = []) {
  const sink = new Proxy({ process: event => processEvents.push(event) }, { get: (target, key) => target[key] ?? (() => {}) });
  const client = await bounded(DshClient.connect(cookie, cwd, sink, id, clientModule, state.runtime.origin));
  clients.push(client);
  return client;
}
async function retain(id) {
  const reference = graph.sessions.retain(id, { source: 'controllerOperation' }); references.push(reference);
  const binding = await bounded(reference.ready);
  return () => binding.eventSource.getSnapshot().entries.map(entry => entry.event);
}
async function passive(id) {
  const result = await bounded(graph.remote.session.events({ address: { kind: 'session', sessionId: id } }));
  assert.ok(result.ok);
  return result.value.records.map(record => record.event);
}
async function checkRoots() {
  // The UI's flattened list omits agentAvailable. Use the non-activating raw controller operation.
  const list = await bounded(graph.remote.session.list({})); assert.ok(list.ok);
  const row = id => list.value.items.find(item => item.sessionId === id);
  assert.equal(row(foreign)?.cwd, foreignRoot);
  assert.equal(row(foreign).agentAvailable, false, 'The foreign session must remain cold');
  assert.equal(row(foreign).running, false);
  if (sender) {
    assert.equal(row(sender)?.cwd, workspace); assert.equal(row(recipient)?.cwd, workspace);
  }
}
function verify(source, target) {
  for (const events of [source, target]) {
    assert.equal(events.filter(e => e.type === 'turn/end').length, 1);
    assert.equal(runtimeSmokeTurnFailure(events), undefined);
  }
  const owner = source.filter(e => e.type === 'user/message' && e.data.source.kind === 'user');
  assert.equal(owner.length, 1); assert.equal(text(owner[0].data.content), request);
  assert.ok(owner[0].data.source.rpcId); assert.equal(owner[0].data.source.principal, undefined);
  const calls = source.filter(e => e.type === 'tool/call').map(e => e.data);
  assert.deepEqual(calls.map(call => call.name), [tool, tool]);
  const results = source.filter(e => e.type === 'tool/result').map(e => e.data.message);
  assert.deepEqual(results.map(r => r.source.callId), calls.map(call => call.callId));
  assert.ok(!results[0].isError); assert.equal(results[1].isError, true);
  assert.equal(text(results[1].content), `Error: ${denial}`);
  const receipt = JSON.parse(text(results[0].content));
  assert.ok(typeof receipt.message_id === 'string' && receipt.message_id);
  const relays = target.filter(e => e.type === 'user/message' && e.data.source.kind === 'agent-message');
  assert.equal(relays.length, 1);
  const relay = relays[0].data;
  assert.deepEqual(relay.source, { kind: 'agent-message', form: 'relay', senderSessionId: sender });
  assert.equal(relay.id, receipt.message_id);
  assert.equal(text(relay.content), `Session ${sender} sent a message: ${delivered}`);
  assert.ok(target.some(e => e.type === 'assistant/message' && JSON.stringify(e.data).includes(answer)));
  return relay.id;
}
function checkPresentation(events, id) {
  const contexts = events.filter(event => event.type === 'context' && event.messageId === id);
  assert.equal(contexts.length, 1); assert.equal(contexts[0].label, 'Agent message');
  assert.ok(contexts[0].detail.includes(delivered));
}
try {
  await listen(server);
  const profile = join(home, 'profiles', 'dsh-companion');
  await mkdir(profile, { recursive: true, mode: 0o700 }); await mkdir(workspace); await mkdir(foreignRoot);
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-dsh-companion', private: true,
    dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
      ...(manifest.launch.profileBundles ?? [])], patchReload: 'startup' } } }), { mode: 0o600 });
  await writeFile(join(profile, 'cordis.patch.yml'), '[]\n', { mode: 0o600 });
  await copyFile(join(payload, 'client-runtime.js'), clientModule);
  const sdk = await import(pathToFileURL(clientModule).href);
  Client = sdk.DshWebClient ?? sdk.default?.DshWebClient;
  await start('seed');
  const baseline = await connect(foreignRoot);
  const settings = await bounded(baseline.createProviderInstance('openai-compatible', { displayName: model, enabled: true,
    baseURL: `http://127.0.0.1:${server.address().port}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: model, contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text'] }] }));
  const selection = { provider: settings.providers.find(p => p.name === model).id, model };
  await bounded(awaitSmokeRoute(graph, baseline, selection));
  await bounded(baseline.selectModel(selection)); await bounded(baseline.prompt(seed, 'seed', 'queue'));
  foreign = baseline.sessionId;
  const seedEvents = await retain(foreign);
  await until(() => seedEvents().some(e => e.type === 'turn/end'));
  assert.equal(runtimeSmokeTurnFailure(seedEvents()), undefined); assert.equal(seeds, 1);
  await stop();

  await start('send');
  const before = await passive(foreign);
  assert.ok(before.some(e => e.type === 'turn/end'));
  await checkRoots();
  const create = () => bounded(graph.sessions.create({ sessionId: randomUUID(), cwd: workspace }));
  sender = await create(); recipient = await create(); assert.notEqual(sender, recipient);
  const live = [];
  const target = await connect(workspace, recipient, live);
  const source = await connect(workspace, sender);
  await bounded(target.selectModel(selection)); await bounded(source.selectModel(selection));
  const sourceEvents = await retain(sender), targetEvents = await retain(recipient);
  await checkRoots();
  await bounded(source.prompt(request, 'owner', 'queue'));
  await until(() => sourceEvents().some(e => e.type === 'turn/end'));
  assert.equal(senderSteps, 3, 'Expected two tools and a final response');
  await until(() => targetEvents().some(e => e.type === 'turn/end'));
  const id = verify(sourceEvents(), targetEvents());
  await until(() => live.some(event => event.messageId === id));
  checkPresentation(live, id);
  await checkRoots(); assert.deepEqual(await passive(foreign), before);
  await stop();

  await start('replay');
  assert.equal(verify(await passive(sender), await passive(recipient)), id);
  const replay = [];
  await connect(workspace, recipient, replay);
  await until(() => replay.some(event => event.messageId === id));
  checkPresentation(replay, id);
  assert.deepEqual(await passive(foreign), before); await checkRoots();
  assert.deepEqual([seeds, senderSteps, deliveries], [1, 3, 1]);
  if (mockError) throw mockError;
  console.log('Session messaging passed: owner, scoped tool catalog, same-root receipt and relay live/replayed, foreign session cold and unchanged.');
} finally {
  try { await stop(); } finally {
    server.closeAllConnections(); await new Promise(done => server.close(done));
    assert.equal(dirname(temporary), parent); assert.ok(basename(temporary).startsWith('dsh-companion-messaging-'));
    await rm(temporary, { recursive: true, force: true });
  }
}
