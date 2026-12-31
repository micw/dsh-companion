#!/usr/bin/env node
/** Keyless real-runtime regression: pasted image handles, local processing, and durable restore. */
import { awaitSmokeRoute } from './smoke-model-route.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runtimeSmokeTurnFailure } from './smoke-runtime-failure.mjs';

const { values } = parseArgs({ options: { payload: { type: 'string' } }, strict: true });
if (!values.payload) throw new Error('Usage: smoke-image-tools-runtime.mjs --payload <existing-verified-payload>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const payload = resolve(values.payload);
const manifest = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
const temporary = await mkdtemp(join(tmpdir(), 'dsh-companion-image-tools-'));
const deadline = Date.now() + 90_000;
const timers = new Set();
const bounded = promise => new Promise((resolveWait, reject) => {
  const timer = setTimeout(() => reject(new Error('Image tools smoke exceeded its 90 second deadline')), Math.max(1, deadline - Date.now()));
  timer.unref(); timers.add(timer);
  Promise.resolve(promise).then(resolveWait, reject).finally(() => { clearTimeout(timer); timers.delete(timer); });
});
const pause = () => bounded(new Promise(done => setTimeout(done, 50)));
const until = async predicate => { while (!predicate()) await pause(); };
const requests = [];
let mockError;
let supervisor, state, graph, source;
const references = [];
// Only the external model is mocked; tools and persistence execute in the owned runtime.
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.headers.authorization, undefined, 'Mock must never receive credentials');
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'image-smoke' }] })); return;
    }
    assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
    let body = ''; for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body);
    const isImageTurn = parsed.messages.some(message => message.role === 'user' && Array.isArray(message.content)
      && message.content.some(block => block.type === 'image_url'));
    console.log('Mock request structure:', JSON.stringify({ imageTurn: isImageTurn, messages: parsed.messages.map(message => ({ role: message.role,
      blocks: Array.isArray(message.content) ? message.content.map(block => block.type) : typeof message.content })) }));
    if (isImageTurn) {
      assert.ok(JSON.stringify(parsed.messages).includes('Current working directory:'), 'Canonical working-directory context must reach the real model request');
      requests.push(parsed);
    }
    assert.ok(requests.length <= 2, 'Expected exactly one tool call and one final response');
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: 'image-smoke', object: 'chat.completion.chunk', created: 1, model: 'image-smoke', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (!isImageTurn) {
      chunk({ role: 'assistant', content: 'Image processing smoke' }); chunk({}, 'stop');
    } else if (requests.length === 1) {
      const tool = parsed.tools?.find(item => item.function?.name === 'process_image');
      assert.ok(tool, 'Actual model request must advertise process_image');
      const user = parsed.messages.find(message => message.role === 'user' && Array.isArray(message.content)
        && message.content.some(block => block.type === 'image_url'));
      assert.ok(Array.isArray(user?.content));
      assert.ok(user.content.some(block => block.type === 'image_url'), 'Pasted image pixels must reach the adapter');
      const handle = user.content.filter(block => block.type === 'text').map(block => block.text).join(' ').match(/sha256:[a-f0-9]{64}/u)?.[0];
      assert.ok(handle, 'Canonical image handle must appear beside pasted pixels');
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_crop', type: 'function', function: {
        name: tool.function.name, arguments: JSON.stringify({ attachment_id: handle,
          crop: { x: 0, y: 0, width: 1, height: 1 }, resize: { width: 2, height: 2 } }),
      } }] });
      chunk({}, 'tool_calls');
    } else {
      assert.ok(parsed.messages.some(message => message.role === 'tool'), 'Actual tool result must reach the adapter');
      chunk({ role: 'assistant', content: 'Processed image.' }); chunk({}, 'stop');
    }
    response.end('data: [DONE]\n\n');
  } catch (error) {
    mockError = error;
    if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Image smoke model request validation failed' } }));
  }
});
const sink = overrides => new Proxy(overrides, { get: (target, key) => target[key] ?? (() => {}) });
const observedToolResults = new Set();
const facadeSink = () => sink({ process(event) {
  if (event.type === 'tool-result') observedToolResults.add(event.callId);
} });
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
  source = await bounded(DshClient.connect(cookie, temporary, facadeSink(), undefined, clientModule, origin));
  const settings = await bounded(source.createProviderInstance('openai-compatible', { displayName: 'Isolated image smoke', enabled: true,
    baseURL: `http://127.0.0.1:${model.address().port}/v1`, protocol: 'openai-completions',
    modelOverrides: [{ id: 'image-smoke', contextWindow: 131072, maxTokens: 4096, reasoning: false, input: ['text', 'image'] }],
  }));
  const provider = settings.providers.find(item => item.name === 'Isolated image smoke'); assert.ok(provider);
  await bounded(awaitSmokeRoute(graph, source, { provider: provider.id, model: 'image-smoke' }));
  await bounded(source.selectModel({ provider: provider.id, model: 'image-smoke' }));
  const require = createRequire(join(root, 'packages/image-generation/package.json'));
  const sharp = require('sharp');
  const fixture = await sharp({ create: { width: 4, height: 3, channels: 4, background: '#2266cc' } }).png().toBuffer();
  await bounded(source.prompt('Inspect the pasted image', 'image-smoke', 'queue', [{ mediaType: 'image/png', data: fixture.toString('base64') }]));
  const sessionId = source.sessionId;
  const reference = graph.sessions.retain(sessionId, { source: 'controllerOperation' }); references.push(reference);
  const binding = await bounded(reference.ready);
  const events = () => binding.eventSource.getSnapshot().entries.map(entry => entry.event);
  await until(() => {
    if (mockError) throw mockError;
    return events().some(event => event.type === 'turn/end');
  });
  if (mockError) throw mockError;
  const terminalFailure = runtimeSmokeTurnFailure(events());
  if (terminalFailure) throw new Error(`Isolated runtime turn failed before image processing: ${JSON.stringify(terminalFailure)}`);
  assert.equal(requests.length, 2, 'Real agent must execute the processing tool then request its final answer');
  const imageBlocks = event => (event.type === 'user/message' ? event.data.content : event.data.message?.content)?.filter(block => block.type === 'image') ?? [];
  const original = events().filter(event => event.type === 'user/message').flatMap(imageBlocks)[0]?.attachment;
  const processed = events().filter(event => event.type === 'tool/result').flatMap(imageBlocks)[0]?.attachment;
  assert.ok(original, 'Canonical user event must retain image metadata');
  assert.ok(processed, 'Canonical tool result must retain image metadata');
  assert.match(original.attachmentId, /^sha256:[a-f0-9]{64}$/u);
  assert.match(processed.attachmentId, /^sha256:[a-f0-9]{64}$/u);
  assert.notEqual(processed.attachmentId, original.attachmentId);
  assert.equal(original.width, 4); assert.equal(original.height, 3);
  assert.equal(processed.width, 2); assert.equal(processed.height, 2);
  assert.equal(processed.mediaType, 'image/png');
  await until(() => observedToolResults.has('call_crop'));
  const result = await bounded(source.readImage(processed.attachmentId));
  assert.equal(result.mediaType, 'image/png');
  const metadata = await sharp(Buffer.from(result.data, 'base64')).metadata();
  assert.equal(metadata.width, 2); assert.equal(metadata.height, 2);
  assert.ok(JSON.stringify(requests[1].messages).includes(processed.attachmentId), 'Processed handle must survive model serialization');
  const serializedImages = requests[1].messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block.type === 'image_url').map(block => block.image_url?.url);
  assert.ok(serializedImages.includes(`data:image/png;base64,${result.data}`), 'Processed pixels must survive tool-result model serialization');
  source.dispose(); source = undefined;
  reference.release(); references.pop();
  await bounded(graph.dispose()); graph = undefined;
  observedToolResults.clear();
  source = await bounded(DshClient.connect(cookie, temporary, facadeSink(), sessionId, clientModule, origin));
  graph = await bounded(Client.connect({ origin, cookie }));
  const restoredReference = graph.sessions.retain(sessionId, { source: 'controllerOperation' }); references.push(restoredReference);
  const restored = await bounded(restoredReference.ready);
  await until(() => restored.eventSource.getSnapshot().entries.some(entry => entry.event.type === 'tool/result'));
  const restoredImages = restored.eventSource.getSnapshot().entries.filter(entry => entry.event.type === 'tool/result').flatMap(entry => imageBlocks(entry.event));
  assert.deepEqual(restoredImages.map(block => block.attachment), [processed], 'Reconnect must restore canonical tool image metadata');
  await until(() => observedToolResults.has('call_crop'));
  assert.deepEqual(await bounded(source.readImage(processed.attachmentId)), result, 'Reconnected client must read the durable result bytes');
  console.log('Isolated real-runtime image regression passed (pasted handle, process_image, 2x2 PNG, durable reconnect; no credentials or external model).');
} finally {
  source?.dispose();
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
  assert.equal(dirname(temporary), tmpdir()); assert.ok(basename(temporary).startsWith('dsh-companion-image-tools-'));
  await rm(temporary, { recursive: true, force: true });
}
