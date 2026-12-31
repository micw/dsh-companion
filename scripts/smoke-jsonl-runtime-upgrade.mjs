#!/usr/bin/env node
/** Two verified Linux payloads, one disposable managed home. No existing data or owner path accepted. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { inventoryTree, runOfflineUpgrade, validateOfflineSnapshot } from './runtime-data-upgrade.mjs';
import { activatePayload, checkRuntimeDataHome, preflightRuntimeDataHome, runtimeDataIdentity, runtimeIdentity, verifyPayload } from '../vscode/out/runtimeInstaller.js';

const { values } = parseArgs({ options: {
  'old-payload': { type: 'string' }, 'new-payload': { type: 'string' }, 'old-client': { type: 'string' },
} });
if (!values['old-payload'] || !values['new-payload'] || !values['old-client']) {
  throw new Error('Usage: smoke-jsonl-runtime-upgrade.mjs --old-payload DIR --new-payload DIR --old-client FILE');
}
process.umask(0o077);
const parent = await realpath(tmpdir());
const root = await mkdtemp(join(parent, 'companion-jsonl-upgrade-'));
const dataHome = join(root, 'data'), ownerRoot = join(root, 'runtime-owner'), snapshot = join(root, 'snapshot');
const storage = join(root, 'storage'), workspace = join(root, 'workspace');
const old = { payload: resolve(values['old-payload']), client: pathToFileURL(resolve(values['old-client'])), version: '0.2.2-rc.3' };
const candidate = { payload: resolve(values['new-payload']), client: new URL('../vscode/out/dshClient.js', import.meta.url), version: '0.3.0-rc.4' };
const model = 'jsonl-upgrade-smoke';
const prompts = ['ORIGINAL_JSONL_TURN', 'CANDIDATE_ONLY_TURN'];
const answers = ['ORIGINAL_JSONL_ANSWER', 'CANDIDATE_ONLY_ANSWER'];
let sessionId, provider, originalId, mockError, calls = 0, stage = 'setup';
const server = createServer(async (req, res) => {
  try {
    assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) { body += chunk; assert.ok(body.length < 2_000_000); }
    const request = JSON.parse(body);
    let content = 'Upgrade smoke'; // Auxiliary title generation.
    if (request.tools?.length) {
      assert.equal(request.model, model);
      assert.ok(calls < 2 && body.includes(prompts[calls]));
      if (calls === 1) assert.ok(body.includes(answers[0]));
      content = answers[calls++];
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: model, model, created: 1,
      object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    emit({ role: 'assistant', content }); emit({}, 'stop'); res.end('data: [DONE]\n\n');
  } catch (error) {
    mockError ??= error;
    if (!res.headersSent) res.writeHead(500);
    res.end('Fixture failed');
  }
});
async function listen(listener) {
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  return `http://127.0.0.1:${listener.address().port}`;
}
async function until(predicate) {
  const deadline = Date.now() + 30_000;
  while (!await predicate()) {
    if (mockError) throw mockError;
    if (Date.now() > deadline) throw new Error('Timeout');
    await delay(50);
  }
}
async function activate(build) {
  const probe = createServer();
  const origin = await listen(probe);
  await new Promise(done => probe.close(done));
  // The actual installer calls ensureManagedProfile under its owner lock before spawning.
  return activatePayload(build.payload, storage, '0.0.0', ownerRoot, dataHome, origin);
}
async function stop(control) {
  try { await control.stop(); } finally { control.dispose(); }
  await until(async () => !(await readdir(ownerRoot)).includes('runtime.json'));
}
async function refused(build) {
  const before = await inventoryTree(dataHome);
  // Explicit maintenance check only. Ordinary activation does not enforce this fence.
  await assert.rejects(checkRuntimeDataHome(dataHome, build.manifest, async () => undefined),
    /DSH data compatibility gate refused activation/);
  assert.deepEqual(await inventoryTree(dataHome), before);
}
async function prepare(operation, source, target) {
  assert.deepEqual(await runOfflineUpgrade({ operation, sourcePayload: source.payload, payload: target.payload,
    dataHome, ownerRoot, snapshot, independentOfflineOperator: true, allExternalWritersStopped: true }),
  { prepared: true, activated: false, operation });
}
function verifyEvents(events, count) {
  const users = events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user');
  assert.equal(users.length, count);
  assert.equal(events.filter(e => e.type === 'turn/end').length, count);
  originalId ??= users[0].data.id;
  assert.ok(originalId && users[0].data.id === originalId);
  for (let i = 0; i < count; i++) {
    assert.ok(JSON.stringify(users[i].data.content).includes(prompts[i]));
    assert.ok(events.some(e => e.type === 'assistant/message' && JSON.stringify(e.data).includes(answers[i])));
  }
  if (count === 1) assert.ok(!JSON.stringify(events).includes(answers[1]));
}
async function run(build, phase, prior, append) {
  stage = `${phase}: activation`;
  const control = await activate(build);
  let graph, client, reference;
  try {
    assert.equal(control.runtimeId, runtimeIdentity(build.manifest));
    await preflightRuntimeDataHome(build.payload, ownerRoot, dataHome);
    const profile = JSON.parse(await readFile(join(dataHome, 'profiles/dsh-companion/package.json'), 'utf8'));
    assert.deepEqual(profile.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...build.manifest.launch.profileBundles]);
    const launch = new URL(await control.bootstrapUrl());
    assert.equal(launch.origin, control.origin);
    const exchange = await fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    assert.equal(exchange.status, 303);
    const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0]; assert.ok(cookie);
    stage = `${phase}: connect`;
    const sdk = await import(pathToFileURL(control.clientModule).href);
    graph = await (sdk.DshWebClient ?? sdk.default.DshWebClient).connect({ origin: control.origin, cookie });
    const list = await graph.remote.session.list({}); assert.ok(list.ok);
    assert.equal(list.value.items.length, prior ? 1 : 0);
    if (prior) assert.equal(list.value.items[0].sessionId, sessionId);
    const sink = new Proxy({}, { get: () => () => {} });
    client = await build.DshClient.connect(cookie, workspace, sink, sessionId, control.clientModule, control.origin);
    stage = `${phase}: provider`;
    let settings = await client.providerSettings();
    if (!prior) {
      assert.equal(settings.providers.length, 0);
      settings = await client.createProviderInstance('openai-compatible', { displayName: model, enabled: true,
        baseURL: `http://127.0.0.1:${server.address().port}/v1`, protocol: 'openai-completions',
        modelOverrides: [{ id: model, contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text'] }] });
      provider = settings.providers[0].id;
    }
    assert.equal(settings.providers.length, 1);
    assert.ok(provider && settings.providers[0].id === provider && settings.providers[0].name === model);
    const retain = async () => {
      assert.ok(sessionId && client.sessionId === sessionId);
      reference = graph.sessions.retain(sessionId, { source: 'controllerOperation' });
      const binding = await reference.ready;
      return () => binding.eventSource.getSnapshot().entries.map(entry => entry.event);
    };
    stage = `${phase}: history`;
    let events;
    if (prior) { events = await retain(); verifyEvents(events(), prior); }
    if (append) {
      stage = `${phase}: turn`;
      await until(async () => {
        const catalog = await (build === old ? graph.remote.session.modelCatalog() : graph.remote.models.catalog());
        return catalog.value?.routableProviders.includes(provider)
          && catalog.value.groups.some(group => group.id === provider && group.models.some(item => item.id === model));
      });
      await client.refreshModelCatalog();
      await client.selectModel({ provider, model });
      await client.prompt(prompts[prior], `turn-${prior}`, 'queue');
      if (!prior) { sessionId = client.sessionId; events = await retain(); }
      await until(() => events().filter(e => e.type === 'turn/end').length > prior);
      verifyEvents(events(), prior + 1);
      assert.equal(calls, prior + 1);
    }
    console.log(`${phase}: one provider, one Session, ${prior + Number(append)} verified turn(s)`);
  } finally {
    try { client?.dispose(); reference?.release(); await graph?.dispose(); } finally { await stop(control); }
  }
}

try {
  const home = join(root, 'home');
  await mkdir(home); await mkdir(workspace); await mkdir(storage);
  process.chdir(root);
  for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key];
  Object.assign(process.env, { HOME: home, TMPDIR: root, DSH_TELEMETRY_DISABLED: '1' });
  for (const build of [old, candidate]) {
    stage = `verify ${build.version}`;
    build.manifest = await verifyPayload(build.payload);
    assert.equal(build.manifest.dsh.upstreamVersion, build.version);
    const compiled = await import(build.client.href);
    build.DshClient = compiled.DshClient ?? compiled.default.DshClient;
    console.log(`Verified ${build.version} ${build.manifest.runtimeId}`);
  }
  await listen(server);
  await run(old, 'seed', 0, true);
  stage = 'snapshot';
  const original = await inventoryTree(dataHome);
  const logs = original.filter(e => e.path.endsWith('.jsonl.zstd') && e.path.includes(sessionId));
  assert.equal(logs.length, 1);
  assert.ok(logs[0].bytes > 0);
  await refused(candidate);
  await prepare('prepare-upgrade', old, candidate);
  const inventory = await validateOfflineSnapshot(snapshot, runtimeDataIdentity(old.manifest));
  assert.deepEqual(inventory.entries, original);
  console.log(`Maintenance check refused unprepared upgrade; verified ${original.length} snapshot entries`);
  await run(candidate, 'upgrade', 1, true);
  await run(candidate, 'candidate restart', 2, false);
  stage = 'downgrade';
  await refused(old);
  console.log('Maintenance check refused unrestored downgrade without data changes');
  stage = 'restore';
  await prepare('restore', candidate, old);
  assert.deepEqual(await inventoryTree(dataHome), original);
  console.log('Restored original paths, modes, sizes and SHA-256 digests');
  await run(old, 'rollback', 1, false);
  if (mockError) throw mockError;
  assert.equal(calls, 2);
  console.log('JSONL managed runtime upgrade smoke passed');
} catch (error) {
  // Avoid printing runtime responses, launch URLs or authentication material.
  const location = (mockError ?? error).stack?.match(/smoke-jsonl-runtime-upgrade\.mjs:\d+:\d+/)?.[0];
  console.error(`Smoke failed at ${stage} (${mockError ? 'mock' : 'runtime'}, ${location ?? 'no script frame'})`);
  process.exitCode = 1;
} finally {
  server.close(); server.closeAllConnections();
  process.chdir(parent);
  assert.equal(await realpath(root), root);
  assert.equal(dirname(root), parent);
  assert.match(basename(root), /^companion-jsonl-upgrade-[a-zA-Z0-9]{6}$/);
  await rm(root, { recursive: true });
}
