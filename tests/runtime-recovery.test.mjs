import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';

const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
assert.ok(deadPid > 0);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-runtime-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  const path = join(root, 'runtime.json');
  const state = { version: 2, instanceId: 'fixture-owner', supervisorPid: deadPid,
    controlOrigin: origin, controlToken: 'fixture-token', runtime: { state: 'stopped', origin } };
  const save = () => writeFile(path, JSON.stringify(state), { mode: 0o600 });
  await save();
  return { root, path, state, save, origin };
}

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const scenario of ['owned starting', 'foreign PID', 'replaced record', 'wrong instance']) {
  test(`startup cancellation authenticates exact spawn and refuses foreign ownership: ${scenario}`, async t => {
    const f = await fixture(t);
    f.state.supervisorPid = process.pid;
    f.state.runtime = { state: 'starting', origin: f.origin, runtimeId: '0.0.1-linux-x64', clientModule: join(f.root, 'client-runtime.js') };
    let stops = 0;
    f.state.controlOrigin = await listen(t, async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer fixture-token');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/status') {
        if (scenario === 'replaced record') {
          f.state.instanceId = 'replacement-instance';
          await f.save();
        }
        res.end(JSON.stringify({ version: 1, instanceId: scenario === 'wrong instance' ? 'foreign-instance' : 'fixture-owner',
          origin: f.origin, state: 'starting' }));
      } else {
        assert.equal(req.url, '/v1/stop');
        stops++;
        res.end('{}');
      }
    });
    await f.save();
    const expected = { supervisorPid: scenario === 'foreign PID' ? deadPid : process.pid,
      runtimeId: f.state.runtime.runtimeId, clientModule: f.state.runtime.clientModule, origin: f.origin };
    if (scenario === 'owned starting') await RuntimeControl.stopStartingSupervisor(f.path, expected);
    else await assert.rejects(RuntimeControl.stopStartingSupervisor(f.path, expected), /refusing|changed|authenticate/);
    assert.equal(stops, scenario === 'owned starting' ? 1 : 0);
  });
}

for (const state of ['stopped', 'ready', 'starting']) {
  test(`discovery treats an abandoned ${state} record as absent without deleting it`, async t => {
    const f = await fixture(t); f.state.runtime.state = state; f.state.runtime.pid = deadPid; await f.save();
    const before = await readFile(f.path, 'utf8');
    assert.equal(await RuntimeControl.fromStateFile(f.path), undefined);
    assert.equal(await readFile(f.path, 'utf8'), before);
  });
}

for (const live of ['supervisor', 'runtime']) {
  test(`connection refusal never discards a live ${live} process`, async t => {
    const f = await fixture(t);
    if (live === 'supervisor') f.state.supervisorPid = process.pid;
    else f.state.runtime.pid = process.pid;
    await f.save(); const before = await readFile(f.path, 'utf8');
    await assert.rejects(RuntimeControl.fromStateFile(f.path), /fetch failed/);
    assert.equal(await readFile(f.path, 'utf8'), before);
  });
}

test('permission denied on a process probe does not establish that the owner exited', async t => {
  const f = await fixture(t); const original = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === deadPid && signal === 0) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return original(pid, signal);
  });
  await assert.rejects(RuntimeControl.fromStateFile(f.path), /fetch failed/);
});

test('an occupied runtime port prevents recovery even when both recorded PIDs are gone', async t => {
  const f = await fixture(t);
  f.state.runtime.origin = await listen(t, (_req, res) => res.end()); await f.save();
  await assert.rejects(RuntimeControl.fromStateFile(f.path), /fetch failed/);
});

for (const status of [401, 503]) {
  test(`HTTP ${status} is not evidence that the owner is abandoned`, async t => {
    const f = await fixture(t);
    f.state.controlOrigin = await listen(t, (_req, res) => res.writeHead(status).end()); await f.save();
    await assert.rejects(RuntimeControl.fromStateFile(f.path), new RegExp(`HTTP ${status}`));
  });
}

test('a hung control endpoint has a bounded deadline and is never replaced', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  f.state.controlOrigin = await listen(t, () => {}); await f.save();
  const before = await readFile(f.path, 'utf8');
  await assert.rejects(RuntimeControl.fromStateFile(f.path), { name: 'TimeoutError' });
  assert.equal(await readFile(f.path, 'utf8'), before);
});

test('untrusted persisted process IDs cannot become process-group liveness probes', async t => {
  const f = await fixture(t);
  for (const pid of [0, -1, 2 ** 32 + process.pid]) {
    f.state.supervisorPid = pid; await f.save();
    await assert.rejects(RuntimeControl.fromStateFile(f.path), /Invalid DSH runtime supervisor state/);
  }
  f.state.supervisorPid = deadPid; f.state.runtime.pid = 0; await f.save();
  await assert.rejects(RuntimeControl.fromStateFile(f.path), /Invalid DSH runtime supervisor state/);
});

test('a rendezvous replaced during stale-owner checks is preserved and requires rediscovery', async t => {
  const f = await fixture(t);
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    const failed = await original(...args).catch(error => error);
    f.state.instanceId = 'replacement'; await f.save();
    throw failed;
  });
  await assert.rejects(RuntimeControl.fromStateFile(f.path), /owner changed/);
  assert.equal(JSON.parse(await readFile(f.path, 'utf8')).instanceId, 'replacement');
});

test('healthy supervisor discovery retains the instance and never requests shutdown', async t => {
  const f = await fixture(t); const calls = [];
  f.state.supervisorPid = process.pid;
  f.state.controlOrigin = await listen(t, (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-token'); calls.push(req.method + ' ' + req.url);
    if (req.url === '/v1/status') res.end(JSON.stringify({ version: 1, instanceId: f.state.instanceId, origin: f.origin, state: 'ready' }));
    else if (req.method === 'PUT') res.end(JSON.stringify({ version: 1, expiresInMs: 45_000 }));
    else res.writeHead(204).end();
  });
  await f.save(); const control = await RuntimeControl.fromStateFile(f.path);
  t.after(() => control?.dispose());
  assert.equal(control.origin, f.origin);
  assert.equal(calls.filter(call => call.includes('/v1/stop')).length, 0);
});

test('packaged startup recovers abandoned ownership and concurrent windows reuse one supervisor',
  { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
    const f = await fixture(t);
    const extension = join(f.root, 'extension'); const storage = join(f.root, 'storage');
    const payload = join(extension, 'runtime', 'payload', 'linux-x64');
    const xdg = join(f.root, 'xdg'); const owner = join(xdg, 'dsh-companion', 'runtime-owner');
    await mkdir(payload, { recursive: true }); await mkdir(owner, { recursive: true }); await mkdir(storage);
    const stateFile = join(owner, 'runtime.json'); await writeFile(stateFile, JSON.stringify(f.state), { mode: 0o600 });
    t.after(async () => {
      try {
        const state = JSON.parse(await readFile(stateFile, 'utf8'));
        await fetch(state.controlOrigin + '/v1/stop', { method: 'POST', headers: { authorization: `Bearer ${state.controlToken}` }, signal: AbortSignal.timeout(2_000) });
      } catch (error) {
        if (error.code !== 'ENOENT' && error.cause?.code !== 'ECONNREFUSED') throw error;
      }
    });
    const supervisor = (await readFile(new URL('../vscode/runtime/supervisor.mjs', import.meta.url), 'utf8')).replace(/^#![^\n]*\n/u, '');
    const launches = join(f.root, 'launches');
    // The fake child announces the product origin but never binds it or accesses product data.
    const files = { 'supervisor.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(launches)}, 'start\\n');\n${supervisor}`, 'client-runtime.js': 'export {};\n',
      dsh: `#!/bin/sh\nexec '${process.execPath}' -e "console.log('dsh web: http://127.0.0.1:3082/?token=fixture');setInterval(()=>{},1000)" -- "$@"\n` };
    const artifacts = [];
    for (const [file, content] of Object.entries(files)) {
      await writeFile(join(payload, file), content);
      artifacts.push({ file, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), executable: file === 'dsh' });
    }
    await writeFile(join(payload, 'runtime-manifest.json'), JSON.stringify({
      formatVersion: 2, runtimeId: 'a'.repeat(64), target: 'linux-x64',
      dsh: { upstreamRepository: 'https://github.com/deepseek-ai/deepseek-harness.git', upstreamVersion: 'fixture', upstreamTag: 'fixture', upstreamCommit: '1'.repeat(40), upstreamTree: '2'.repeat(40), modified: false,
        patchSetSha256: createHash('sha256').digest('hex'), patches: [] },
      launch: { executable: 'dsh', args: [], profileBundles: ['@dsh-companion/bundle'] }, artifacts,
    }));
    const installer = pathToFileURL(resolve('vscode/out/runtimeInstaller.js')).href;
    const setup = `
      import { connectRuntime } from ${JSON.stringify(installer)};
      import { readFile, writeFile } from 'node:fs/promises';
      const context = { extensionMode: 1, extensionUri: { scheme: 'file', fsPath: ${JSON.stringify(extension)} },
        globalStorageUri: { scheme: 'file', fsPath: ${JSON.stringify(storage)} }, extension: { packageJSON: { version: '1.0.1' } } };
    `;
    const run = program => promisify(execFile)(process.execPath, ['--input-type=module', '-e', setup + program],
      { env: { ...process.env, XDG_DATA_HOME: xdg }, timeout: 18_000 });
    await writeFile(stateFile, JSON.stringify({ ...f.state, supervisorPid: process.pid }), { mode: 0o600 });
    await run(`import assert from 'node:assert/strict'; await assert.rejects(connectRuntime(context), /fetch failed/);`);
    await assert.rejects(readFile(launches), { code: 'ENOENT' });
    await writeFile(stateFile, JSON.stringify(f.state), { mode: 0o600 });
    await run(`
      const controls = [];
      try {
        const [a,b] = await Promise.all([connectRuntime(context), connectRuntime(context)]); controls.push(a,b);
        const first = JSON.parse(await readFile(${JSON.stringify(stateFile)}, 'utf8'));
        await writeFile(${JSON.stringify(join(f.root, 'result.json'))}, JSON.stringify({ instanceId: first.instanceId,
          runtimeId: a.runtimeId, sameOrigin: a.origin === b.origin, supervisorPid: first.supervisorPid }));
      } finally { if (controls[0]) await controls[0].stop(); for (const c of controls) c.dispose(); }
    `);
    const result = JSON.parse(await readFile(join(f.root, 'result.json'), 'utf8'));
    assert.notEqual(result.instanceId, f.state.instanceId);
    assert.equal(result.runtimeId, `runtime-${'a'.repeat(64)}-linux-x64`);
    assert.equal(result.sameOrigin, true);
    assert.notEqual(result.supervisorPid, deadPid);
    assert.equal(await readFile(launches, 'utf8'), 'start\n');
  });
