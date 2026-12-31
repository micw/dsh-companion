import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { RuntimeSupervisor, parseConfig } from '../vscode/runtime/supervisor.mjs';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';

test('supervisor validates a loopback DSH runtime configuration', () => {
  assert.throws(() => parseConfig({}), /Invalid DSH Companion runtime supervisor configuration/);
  assert.equal(parseConfig({
    version: 1,
    stateFile: '/tmp/state.json',
    command: process.execPath,
    args: [],
    cwd: '/tmp',
    origin: 'http://127.0.0.1:3081',
  }).backendVersion, 'Unavailable');
  assert.throws(() => parseConfig({
    version: 1,
    stateFile: '/tmp/state.json',
    command: process.execPath,
    args: [],
    cwd: '/tmp',
    origin: 'http://example.com:3081',
    backendVersion: '0.1.5-rc.2',
  }), /loopback/);
  assert.throws(() => parseConfig({
    version: 1,
    stateFile: '/tmp/state.json',
    command: process.execPath,
    args: [],
    cwd: '/tmp',
    origin: 'http://127.0.0.1:3081',
    backendVersion: '0.1.5-rc.2',
    runtimeId: 'unversioned',
  }), /runtime identity/);
  assert.equal(parseConfig({
    version: 1,
    stateFile: '/tmp/state.json',
    command: process.execPath,
    args: [],
    cwd: '/tmp',
    origin: 'http://127.0.0.1:3082',
    runtimeId: `runtime-${'a'.repeat(64)}-linux-x64`,
  }).runtimeId, `runtime-${'a'.repeat(64)}-linux-x64`);
});

test('RuntimeControl keeps an older supervisor without a version endpoint usable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-old-supervisor-'));
  const stateFile = join(root, 'runtime.json');
  const instanceId = 'old-supervisor';
  const token = 'old-token';
  const origin = 'http://127.0.0.1:3081';
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === 'GET' && request.url === '/v1/status') {
      response.end(JSON.stringify({ version: 1, instanceId, state: 'ready', origin }));
      return;
    }
    if (request.method === 'PUT' && request.url?.startsWith('/v1/clients/') === true) {
      response.end(JSON.stringify({ version: 1, expiresInMs: 45_000 }));
      return;
    }
    if (request.method === 'DELETE' && request.url?.startsWith('/v1/clients/') === true) {
      response.writeHead(204).end();
      return;
    }
    response.writeHead(404).end();
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await writeFile(stateFile, JSON.stringify({
      version: 2,
      instanceId,
      supervisorPid: process.pid,
      controlOrigin: `http://127.0.0.1:${String(address.port)}`,
      controlToken: token,
      runtime: { state: 'ready', origin, runtimeId: `runtime-${'a'.repeat(64)}-linux-x64` },
    }));
    const control = await RuntimeControl.fromStateFile(stateFile);
    assert.ok(control);
    assert.equal(control.runtimeId, `runtime-${'a'.repeat(64)}-linux-x64`);
    assert.equal(await control.backendVersion(), 'Unavailable');
    control.dispose();
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
    await rm(root, { recursive: true, force: true });
  }
});

test('supervisor publishes authenticated lifecycle state and stops its DSH process tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-supervisor-'));
  const extensionPath = join(root, 'dsh-companion', 'vscode');
  const stateFile = join(root, '.dev', 'dsh-companion', 'runtime.json');
  const childProgram = [
    "console.log('dsh web: http://127.0.0.1:39181/?token=test-token')",
    'setInterval(() => {}, 1000)',
  ].join(';');
  const supervisor = new RuntimeSupervisor({
    version: 1,
    stateFile,
    command: process.execPath,
    args: ['-e', childProgram],
    cwd: root,
    origin: 'http://127.0.0.1:39181',
    backendVersion: '0.1.5-rc.2',
    runtimeId: 'source',
    clientModule: join(root, 'client-runtime.js'),
  });

  try {
    await supervisor.start();
    const state = await waitForState(stateFile, (value) => value.runtime?.state === 'ready');
    assert.equal(state.version, 2);
    assert.equal(state.runtime.origin, 'http://127.0.0.1:39181');
    assert.equal(state.runtime.runtimeId, 'source');
    assert.equal(state.runtime.clientModule, join(root, 'client-runtime.js'));
    assert.equal(typeof state.runtime.pid, 'number');
    assert.equal('bootstrapUrl' in state, false);

    const headers = { authorization: `Bearer ${state.controlToken}` };
    const status = await fetch(`${state.controlOrigin}/v1/status`, { headers });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      version: 1,
      instanceId: state.instanceId,
      state: 'ready',
      origin: 'http://127.0.0.1:39181',
      runtimePid: state.runtime.pid,
      runtimeStartedAt: state.runtime.startedAt,
      clients: 0,
      idleShutdown: 'awaiting-dsh-quiescence',
    });

    const unauthorized = await fetch(`${state.controlOrigin}/v1/backend-version`);
    assert.equal(unauthorized.status, 401);
    const backendVersion = await fetch(`${state.controlOrigin}/v1/backend-version`, { headers });
    assert.equal(backendVersion.status, 200);
    assert.equal(await backendVersion.json(), '0.1.5-rc.2');
    const bootstrap = await fetch(`${state.controlOrigin}/v1/bootstrap`, { headers });
    assert.equal(bootstrap.status, 200);
    assert.deepEqual(await bootstrap.json(), {
      version: 1,
      launchUrl: 'http://127.0.0.1:39181/?token=test-token',
    });

    const lease = await fetch(`${state.controlOrigin}/v1/clients/test-client`, {
      method: 'PUT',
      headers,
    });
    assert.equal(lease.status, 200);
    assert.equal((await lease.json()).expiresInMs, 45_000);
    assert.equal((await fetch(`${state.controlOrigin}/v1/status`, { headers }).then((value) => value.json())).clients, 1);
    const release = await fetch(`${state.controlOrigin}/v1/clients/test-client`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(release.status, 204);

    const control = await RuntimeControl.discover({ fsPath: extensionPath });
    assert.ok(control);
    assert.equal(control.origin, 'http://127.0.0.1:39181');
    assert.equal(control.runtimeId, 'source');
    assert.equal(control.clientModule, join(root, 'client-runtime.js'));
    assert.equal(await control.backendVersion(), '0.1.5-rc.2');
    assert.equal(new URL(await control.bootstrapUrl()).searchParams.get('token'), 'test-token');
    control.dispose();

    const runtimePid = state.runtime.pid;
    await supervisor.stop('test complete');
    assert.equal(processExists(runtimePid), false);
    await assert.rejects(stat(stateFile), (error) => error?.code === 'ENOENT');
  } finally {
    await supervisor.stop('test cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

test('DSH receives handover launch values only from explicit supervisor config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-supervisor-env-'));
  const keys = ['HANDOVER_ROOT', 'DEPLOYMENT_ID', 'DEPLOYMENT_DIRECTORY', 'ACTIVE_RECORD', 'HANDOVER_TRANSACTION_ID']
    .map((suffix) => `DSH_COMPANION_${suffix}`);
  const trusted = Object.fromEntries(keys.map((key) => [key, `trusted-${key}`]));
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) process.env[key] = 'ambient';
    const environmentFile = join(root, 'environment');
    await writeFile(environmentFile, [...keys.map((key) => `${key}=file`), 'TEST_UNRELATED_ENV=preserved'].join('\n'));
    for (const environment of [{}, trusted]) {
      const stateFile = join(root, 'state.json');
      const report = join(root, 'environment.json');
      const origin = 'http://127.0.0.1:39181';
      const program = [
        `require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify(Object.fromEntries(${JSON.stringify([...keys, 'TEST_UNRELATED_ENV'])}.map(key => [key, process.env[key]]))))`,
        `console.log('dsh web: ${origin}/?token=test-token')`,
        'setInterval(() => {}, 1000)',
      ].join(';');
      const supervisor = new RuntimeSupervisor({ version: 1, stateFile, command: process.execPath,
        args: ['-e', program], cwd: root, origin, environment, environmentFile });
      try {
        await supervisor.start();
        await waitForState(stateFile, (value) => value.runtime?.state === 'ready');
        assert.deepEqual(JSON.parse(await readFile(report, 'utf8')), { ...environment, TEST_UNRELATED_ENV: 'preserved' });
      } finally {
        await supervisor.stop('test cleanup');
      }
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

for (const failPublication of [false, true]) {
  test(`shutdown drains an in-flight ready publication${failPublication ? ' that fails' : ''}`, { timeout: 5_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-companion-state-drain-'));
    const stateFile = join(root, 'runtime.json');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const published = [];
    let temporary;
    const supervisor = new RuntimeSupervisor({
      version: 1, stateFile, command: process.execPath,
      args: ['-e', "console.log('dsh web: http://127.0.0.1:39181/?token=test-token');setInterval(() => {}, 1000)"],
      cwd: root, origin: 'http://127.0.0.1:39181', runtimeId: 'source',
    }, { writeState: async (path, instanceId, state) => {
      published.push(state.runtime.state);
      if (state.runtime.state === 'ready') {
        temporary = `${path}.${instanceId}.tmp`;
        await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
        entered.resolve(state.runtime.pid);
        await release.promise;
        if (failPublication) throw new Error('Fixture publication failure');
      }
      await writeFile(path, JSON.stringify(state), { mode: 0o600 });
    } });
    try {
      await supervisor.start();
      const pid = await entered.promise;
      let stopped = false;
      const stopping = supervisor.stop('in-flight publication test');
      assert.equal(supervisor.stop('second caller'), stopping);
      void stopping.then(() => { stopped = true; });
      while (processExists(pid)) await new Promise(resolve => setTimeout(resolve, 10));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(stopped, false, 'Stop must wait for the held publication even after child exit');
      release.resolve();
      await stopping;
      await supervisor.wait();
      await assert.rejects(stat(stateFile), error => error?.code === 'ENOENT');
      await assert.rejects(stat(temporary), error => error?.code === 'ENOENT');
      assert.deepEqual(published, ['stopped', 'ready'], 'Child exit must not enqueue another publication');
      await assert.rejects(supervisor.start(), /stopped/);
    } finally {
      release.resolve();
      await supervisor.stop('fixture cleanup');
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('stop during initial publication prevents a late Runtime spawn', { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-initial-state-'));
  const stateFile = join(root, 'runtime.json');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  const supervisor = new RuntimeSupervisor({
    version: 1, stateFile, command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root,
    origin: 'http://127.0.0.1:39181',
  }, { writeState: async (path, _instanceId, state) => {
    writes += 1;
    entered.resolve();
    await release.promise;
    await writeFile(path, JSON.stringify(state), { mode: 0o600 });
  } });
  try {
    const starting = supervisor.start();
    await entered.promise;
    const stopping = supervisor.stop('initial publication test');
    release.resolve();
    await Promise.all([starting, stopping]);
    assert.equal(supervisor.snapshot().runtimePid, undefined);
    assert.equal(writes, 1);
    await assert.rejects(stat(stateFile), error => error?.code === 'ENOENT');
  } finally {
    release.resolve();
    await supervisor.stop('fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

test('stop immediately after start drains initialization without opening a late endpoint', { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-early-stop-'));
  const stateFile = join(root, 'runtime.json');
  let writes = 0;
  const supervisor = new RuntimeSupervisor({
    version: 1, stateFile, command: process.execPath, args: [], cwd: root,
    origin: 'http://127.0.0.1:39181',
  }, { writeState: async () => { writes += 1; } });
  try {
    const starting = supervisor.start();
    await assert.rejects(supervisor.start(), /already started/);
    await Promise.all([starting, supervisor.stop('early initialization test')]);
    await supervisor.wait();
    assert.equal(writes, 0);
    assert.equal(supervisor.snapshot().runtimePid, undefined);
    await assert.rejects(stat(stateFile), error => error?.code === 'ENOENT');
  } finally {
    await supervisor.stop('fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

test('a ready publication failure stops the child and drains its temporary state', { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-publication-failure-'));
  const stateFile = join(root, 'runtime.json');
  const failed = Promise.withResolvers();
  let temporary;
  let controlOrigin;
  const supervisor = new RuntimeSupervisor({
    version: 1, stateFile, command: process.execPath,
    args: ['-e', "console.log('dsh web: http://127.0.0.1:39181/?token=test-token');setInterval(() => {}, 1000)"],
    cwd: root, origin: 'http://127.0.0.1:39181',
  }, { writeState: async (path, instanceId, state) => {
    controlOrigin = state.controlOrigin;
    if (state.runtime.state === 'ready') {
      temporary = `${path}.${instanceId}.tmp`;
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      failed.resolve(state.runtime.pid);
      throw new Error('Fixture publication failure');
    }
    await writeFile(path, JSON.stringify(state), { mode: 0o600 });
  } });
  try {
    await supervisor.start();
    const pid = await failed.promise;
    await supervisor.wait();
    assert.equal(processExists(pid), false);
    await assert.rejects(stat(stateFile), error => error?.code === 'ENOENT');
    await assert.rejects(stat(temporary), error => error?.code === 'ENOENT');
    await assert.rejects(fetch(`${controlOrigin}/v1/status`));
  } finally {
    await supervisor.stop('fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
});

async function waitForState(path, predicate) {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      const value = JSON.parse(await readFile(path, 'utf8'));
      if (predicate(value)) return value;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for supervisor state');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}
