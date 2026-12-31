import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  activatePayload,
  checkRuntimeDataHome,
  prepareRuntimeDataHome,
  preflightRuntimeDataHome,
  runtimeDataIdentity,
  cleanupVersions,
  companionDataHome,
  companionLifecycleRoot,
  connectRuntime,
  ensureManagedProfile,
  installPayload,
  readRuntimeManifest,
  runtimeIdentity,
  runtimeStoragePath,
  shouldReuseInstalledRuntime,
  shouldReuseSourceRuntime,
  verifyPayload,
  withManagerLock,
} from '../vscode/out/runtimeInstaller.js';

import { RuntimeControl } from '../vscode/out/runtimeControl.js';
import { runOfflineUpgrade } from '../scripts/runtime-data-upgrade.mjs';
import { developmentRuntimeLaunchUrl, guardedSourceStartup } from '../scripts/source-runtime-safety.mjs';

const roots = [];

test('packaged activation without a payload never falls back to a source owner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-no-payload-'));
  roots.push(root);
  const context = {
    extensionMode: 1,
    extensionUri: { scheme: 'file', fsPath: root },
    globalStorageUri: { scheme: 'file', fsPath: join(root, 'storage') },
  };
  let disposed = 0;
  const source = { runtimeId: 'source', dispose() { disposed += 1; } };
  const state = t.mock.method(RuntimeControl, 'fromStateFile', async () => source);
  const discovery = t.mock.method(RuntimeControl, 'discover', async () => source);
  assert.equal(await connectRuntime(context), undefined);
  assert.equal(disposed, 1);
  assert.equal(discovery.mock.callCount(), 0);

  state.mock.mockImplementation(async () => undefined);
  assert.equal(await connectRuntime(context), undefined);
  assert.equal(disposed, 2, 'source owners discovered beside the extension are rejected too');

  const installed = { runtimeId: 'installed-version' };
  discovery.mock.mockImplementation(async () => installed);
  assert.equal(await connectRuntime(context), installed, 'installed fallback remains available');
});
test.afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixturePayload(version = '0.0.20260914103045', runtimeId) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-payload-'));
  roots.push(root);
  const files = {
    dsh: '#!/bin/sh\nexit 0\n',
    'dsh-rg': '#!/bin/sh\nexit 0\n',
    'client-runtime.js': 'export const runtime = true;\n',
    'supervisor.mjs': 'export const supervisor = true;\n',
    'DSH-LICENSE': 'MIT\n',
    'DSH-THIRD_PARTY-NOTICES.md': '# Notices\n',
  };
  const artifacts = [];
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(root, file), content);
    artifacts.push({
      file,
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
      executable: file === 'dsh' || file === 'dsh-rg',
    });
  }
  await writeFile(join(root, 'runtime-manifest.json'), `${JSON.stringify({
    ...(runtimeId === undefined ? { formatVersion: 1, companionVersion: version } : { formatVersion: 2, runtimeId }),
    target: 'linux-x64',
    dsh: {
      upstreamRepository: 'https://github.com/deepseek-ai/deepseek-harness.git',
      upstreamVersion: '0.1.5-rc.2',
      upstreamTag: 'dsh-v0.1.5-rc.2',
      upstreamCommit: '1'.repeat(40),
      upstreamTree: '2'.repeat(40),
      modified: false,
      patchSetSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      patches: [],
    },
    launch: {
      executable: 'dsh',
      args: ['web', '--no-open'],
      profileBundles: [
        '@dsh-companion/bundle',
        '@dsh-companion/provider-openai-compatible',
        '@dsh-companion/provider-claude-wrapper-advanced',
        '@dsh-companion/provider-codex-wrapper-advanced',
      ],
    },
    artifacts,
  }, null, 2)}\n`);
  return root;
}

test('failed activation after a candidate write fences old readers but allows same-runtime retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-data-fence-'));
  roots.push(root);
  const home = join(root, 'home');
  const candidate = await readRuntimeManifest(await fixturePayload());
  const old = structuredClone(candidate);
  old.dsh.upstreamCommit = 'a'.repeat(40);
  await checkRuntimeDataHome(home, candidate, async () => undefined);
  await mkdir(home);
  await writeFile(join(home, 'candidate-event'), 'required-new-event');
  await assert.rejects(checkRuntimeDataHome(home, old, async () => old), /compatibility gate/);
  await checkRuntimeDataHome(home, candidate, async () => old);
  assert.equal(await readFile(join(home, 'candidate-event'), 'utf8'), 'required-new-event');
  const frontendOnly = structuredClone(candidate);
  frontendOnly.companionVersion = '0.0.99';
  assert.equal(runtimeDataIdentity(frontendOnly), runtimeDataIdentity(candidate));
});

test('a populated legacy home is attributed to its previous writer before cross-version startup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-legacy-fence-'));
  roots.push(root);
  const home = join(root, 'home');
  await mkdir(home);
  await writeFile(join(home, 'canonical'), 'existing');
  const previous = await readRuntimeManifest(await fixturePayload());
  const candidate = structuredClone(previous);
  candidate.dsh.upstreamCommit = 'b'.repeat(40);
  await assert.rejects(checkRuntimeDataHome(home, candidate, async () => previous), /compatibility gate/);
  await checkRuntimeDataHome(home, previous, async () => undefined);
});

test('existing unknown home fails closed; explicit offline preparation supports upgrade and restore', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-data-restore-'));
  roots.push(root);
  const home = join(root, 'home');
  const owner = join(root, 'runtime-owner');
  const payload = await fixturePayload();
  const manifest = await readRuntimeManifest(payload);
  await mkdir(home);
  await writeFile(join(home, 'snapshot-data'), 'old');
  await assert.rejects(checkRuntimeDataHome(home, manifest, async () => undefined), /compatibility gate/);
  await assert.rejects(prepareRuntimeDataHome(payload, owner, home, async () => {
    await rm(home, { recursive: true });
    await mkdir(home);
    throw new Error('restore incomplete');
  }), /restore incomplete/);
  await assert.rejects(checkRuntimeDataHome(home, manifest, async () => manifest), /compatibility gate/);
  await prepareRuntimeDataHome(payload, owner, home, async () => {
    await writeFile(join(home, 'snapshot-data'), 'verified snapshot');
  });
  await checkRuntimeDataHome(home, manifest, async () => undefined);
  assert.equal(await readFile(join(home, 'snapshot-data'), 'utf8'), 'verified snapshot');
  let called = false;
  await assert.rejects(prepareRuntimeDataHome(payload, owner, home, async () => {
    called = true;
  }, 'f'.repeat(64)), /source compatibility identity changed/);
  assert.equal(called, false);
  await checkRuntimeDataHome(home, manifest, async () => undefined);
});

test('offline CLI snapshots, authorizes candidate, and restores old data and identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cli-lifecycle-'));
  roots.push(root);
  const home = join(root, 'home');
  const owner = join(root, 'runtime-owner');
  await mkdir(home, { mode: 0o700 });
  await mkdir(owner, { mode: 0o700 });
  await writeFile(join(home, 'canonical'), 'old-data', { mode: 0o600 });
  const sourcePayload = await fixturePayload();
  const payload = await fixturePayload();
  const manifestPath = join(payload, 'runtime-manifest.json');
  const raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  raw.dsh.upstreamCommit = 'b'.repeat(40);
  await writeFile(manifestPath, JSON.stringify(raw));
  const old = await readRuntimeManifest(sourcePayload);
  const candidate = await readRuntimeManifest(payload);
  await checkRuntimeDataHome(home, old, async () => old);
  const config = { operation: 'prepare-upgrade', payload, sourcePayload, ownerRoot: owner,
    dataHome: home, snapshot: join(root, 'snapshot'), allExternalWritersStopped: true, independentOfflineOperator: true };
  assert.deepEqual(await runOfflineUpgrade(config), { prepared: true, activated: false, operation: 'prepare-upgrade' });
  await checkRuntimeDataHome(home, candidate, async () => undefined);
  await writeFile(join(home, 'canonical'), 'candidate-event');
  await assert.rejects(checkRuntimeDataHome(home, old, async () => old), /compatibility gate/);
  await runOfflineUpgrade({ ...config, operation: 'restore', payload: sourcePayload, sourcePayload: payload });
  await checkRuntimeDataHome(home, old, async () => undefined);
  assert.equal(await readFile(join(home, 'canonical'), 'utf8'), 'old-data');
});

test('offline preparation refuses unresolved ownership without running restore callback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-data-owner-'));
  roots.push(root);
  const owner = join(root, 'runtime-owner');
  await mkdir(owner);
  await writeFile(join(owner, 'runtime.json'), '{}');
  let called = false;
  await assert.rejects(prepareRuntimeDataHome(await fixturePayload(), owner, join(root, 'home'), async () => {
    called = true;
  }));
  assert.equal(called, false);
});

test('development extension discovers explicit isolated source rendezvous instead of managed home', async t => {
  const prior = process.env.DSH_COMPANION_ISOLATED_SOURCE_HOME;
  process.env.DSH_COMPANION_ISOLATED_SOURCE_HOME = '/tmp/disposable-source-test/home';
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_COMPANION_ISOLATED_SOURCE_HOME;
    else process.env.DSH_COMPANION_ISOLATED_SOURCE_HOME = prior;
  });
  const root = await mkdtemp(join(tmpdir(), 'dsh-source-sdk-'));
  roots.push(root);
  const required = JSON.parse(await readFile(new URL('../runtime/dsh/upstream.json', import.meta.url), 'utf8'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: required.upstream.version }));
  const source = { runtimeId: 'source', clientModule: join(root, 'packages', 'api', 'client-runtime', 'lib', 'index.js'), dispose() {} };
  let discovered;
  t.mock.method(RuntimeControl, 'fromStateFile', async path => { discovered = path; return source; });
  const context = { extensionMode: 2, extensionUri: { fsPath: new URL('../vscode', import.meta.url).pathname } };
  assert.equal(await connectRuntime(context), source);
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '0.0.0-stale' }));
  await assert.rejects(connectRuntime(context), /Isolated source SDK version is incompatible/);
  assert.equal(discovered, '/tmp/disposable-source-test/runtime-owner/runtime.json');
});

test('runtime manager recovers a lock left by a terminated extension host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manager-lock-'));
  roots.push(root);
  await writeFile(join(root, 'manager.lock'), '999999999\n');
  let entered = false;
  await withManagerLock(root, async () => { entered = true; });
  assert.equal(entered, true);
  await assert.rejects(stat(join(root, 'manager.lock')), { code: 'ENOENT' });
});

test('runtime manager never steals a live owner and serializes waiting windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manager-lock-'));
  roots.push(root);
  let release;
  const held = withManagerLock(root, () => new Promise(resolve => { release = resolve; }));
  while (release === undefined) await new Promise(resolve => setTimeout(resolve, 5));
  let entered = false;
  const waiting = withManagerLock(root, async () => { entered = true; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(entered, false);
  release();
  await Promise.all([held, waiting]);
  assert.equal(entered, true);
});

test('runtime manager recovers an abandoned recovery guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manager-lock-'));
  roots.push(root);
  await writeFile(join(root, 'manager.lock'), '999999999\n');
  const guard = join(root, 'manager.recovery.lock');
  await writeFile(guard, '999999999\n');
  const old = new Date(Date.now() - 10_000);
  await utimes(guard, old, old);
  await withManagerLock(root, async () => {});
  await assert.rejects(stat(guard), { code: 'ENOENT' });
});

test('simultaneous recovery claims preserve exclusive runtime ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manager-lock-'));
  roots.push(root);
  await writeFile(join(root, 'manager.lock'), '999999999\n');
  let active = 0;
  const calls = Array.from({ length: 5 }, () => withManagerLock(root, async () => {
    active += 1;
    assert.equal(active, 1);
    await new Promise(resolve => setTimeout(resolve, 25));
    active -= 1;
  }));
  await Promise.all(calls);
});

test('runtime payload validation checks every declared file and rejects extras', async () => {
  const payload = await fixturePayload();
  const manifest = await verifyPayload(payload);
  assert.equal(manifest.target, 'linux-x64');
  assert.equal(manifest.artifacts.length, 6);
  assert.deepEqual(manifest.launch.profileBundles, [
    '@dsh-companion/bundle',
    '@dsh-companion/provider-openai-compatible',
    '@dsh-companion/provider-claude-wrapper-advanced',
    '@dsh-companion/provider-codex-wrapper-advanced',
  ]);

  await writeFile(join(payload, 'client-runtime.js'), 'tampered\n');
  await assert.rejects(verifyPayload(payload), /integrity failed/);
  await writeFile(join(payload, 'client-runtime.js'), 'export const runtime = true;\n');
  await writeFile(join(payload, 'undeclared'), 'unexpected\n');
  await assert.rejects(verifyPayload(payload), /undeclared files/);
});

test('retained pre-endpoint payload remains valid for automatic startup rollback', async () => {
  const payload = await fixturePayload();
  const manifestPath = join(payload, 'runtime-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.launch.profileBundles = ['@dsh-companion/bundle', '@dsh-companion/provider-openrouter',
    '@dsh-companion/provider-claude-wrapper-advanced', '@dsh-companion/provider-codex-wrapper-advanced'];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  assert.deepEqual((await verifyPayload(payload)).launch.profileBundles, manifest.launch.profileBundles);
});

test('runtime payload validation rejects malformed or reordered profile bundles', async () => {
  const payload = await fixturePayload();
  const manifestPath = join(payload, 'runtime-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.launch.profileBundles.reverse();
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(verifyPayload(payload), /profile bundle list/);
});

test('runtime payload validation requires complete official DSH provenance', async () => {
  const payload = await fixturePayload();
  const manifestPath = join(payload, 'runtime-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.dsh.upstreamRepository = 'https://example.invalid/dsh';
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(verifyPayload(payload), /runtime provenance/);
});

test('runtime installation verifies new bytes and reuses a matching installed identity without rehashing', async () => {
  const payload = await fixturePayload();
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-storage-'));
  roots.push(storage);
  const version = '0.0.20260914103045';
  const phases = [];
  const installed = await installPayload(payload, storage, version, phase => phases.push(phase));
  assert.deepEqual(phases, ['installing']);
  assert.equal(installed, join(storage, 'runtime', 'versions', `${version}-linux-x64`));
  assert.equal(await installPayload(payload, storage, version, phase => phases.push(phase)), installed);
  assert.deepEqual(phases, ['installing'], 'reusing an installed identity does not announce installation');
  assert.equal((await stat(join(installed, 'dsh'))).mode & 0o777, 0o700);

  await writeFile(join(installed, 'DSH-LICENSE'), 'different\n');
  await rm(join(payload, 'dsh'));
  assert.equal((await readRuntimeManifest(installed)).artifacts.length, 6);
  assert.equal(await installPayload(payload, storage, version), installed);
  await assert.rejects(verifyPayload(installed), /integrity failed/);
  await assert.rejects(installPayload(payload, storage, '0.0.1'), /does not match/);
});

test('a new installation rejects changed packaged bytes before publishing a runtime directory', async () => {
  const payload = await fixturePayload();
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-storage-'));
  roots.push(storage);
  await writeFile(join(payload, 'dsh'), 'changed\n');
  const phases = [];
  await assert.rejects(installPayload(payload, storage, '0.0.20260914103045', phase => phases.push(phase)),
    /integrity failed/);
  assert.deepEqual(phases, ['installing']);
  await assert.rejects(stat(join(storage, 'runtime', 'versions', '0.0.20260914103045-linux-x64')),
    { code: 'ENOENT' });
});

test('a reused runtime refuses a different installed manifest for the same identity', async () => {
  const payload = await fixturePayload();
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-storage-'));
  roots.push(storage);
  const version = '0.0.20260914103045';
  const installed = await installPayload(payload, storage, version);
  const path = join(installed, 'runtime-manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.launch.args.push('--different');
  await writeFile(path, `${JSON.stringify(manifest)}\n`);
  await assert.rejects(installPayload(payload, storage, version), /differs from the packaged payload/);
});

test('identical input IDs never permit silently replacing different artifact hashes', async () => {
  const id = 'a'.repeat(64);
  const first = await fixturePayload('0.0.20260914103045', id);
  const second = await fixturePayload('0.0.20260914103045', id);
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-artifact-collision-')); roots.push(storage);
  await installPayload(first, storage, '0.0.20260914103045');
  const path = join(second, 'runtime-manifest.json'); const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.artifacts[0].sha256 = 'b'.repeat(64);
  await writeFile(path, `${JSON.stringify(manifest)}\n`);
  await assert.rejects(installPayload(second, storage, '0.0.20260915103045'), /differs from the packaged payload/);
});

test('content-addressed runtime survives a frontend-only Extension version change', async () => {
  const runtimeId = 'a'.repeat(64);
  const payload = await fixturePayload('0.0.20260914103045', runtimeId);
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-storage-'));
  roots.push(storage);
  const manifest = await verifyPayload(payload);
  const directory = join(storage, 'runtime', 'versions', `runtime-${runtimeId}-linux-x64`);
  const phases = [];
  assert.equal(runtimeIdentity(manifest), `runtime-${runtimeId}-linux-x64`);
  assert.equal(await installPayload(payload, storage, '0.0.20260914103045', phase => phases.push(phase)), directory);
  assert.equal(await installPayload(payload, storage, '0.0.20260915103045', phase => phases.push(phase)), directory);
  assert.deepEqual(phases, ['installing']);
  assert.equal(shouldReuseInstalledRuntime(directory, runtimeIdentity(manifest), directory, manifest), true);
  assert.equal(shouldReuseInstalledRuntime(directory, 'older-runtime', directory, manifest), false);
  assert.equal(shouldReuseInstalledRuntime(undefined, runtimeIdentity(manifest), directory, manifest), false);
  await assert.rejects(installPayload(payload, storage, 'not-a-version'), /Invalid DSH Companion extension version/);
  const invalid = JSON.parse(await readFile(join(payload, 'runtime-manifest.json'), 'utf8'));
  invalid.runtimeId = 'bad';
  await writeFile(join(payload, 'runtime-manifest.json'), `${JSON.stringify(invalid)}\n`);
  await assert.rejects(verifyPayload(payload), /invalid DSH Companion runtime manifest/i);
});

async function adoptionFixture(t, { exact = false, missingClient = false } = {}) {
  const payload = await fixturePayload(undefined, 'c'.repeat(64));
  const root = await mkdtemp(join(tmpdir(), 'dsh-companion-adoption-'));
  roots.push(root);
  const storage = join(root, 'desktop');
  const installed = await installPayload(payload, storage, '0.0.1');
  const running = await installPayload(payload, join(root, 'ssh'), '0.0.1');
  const old = await installPayload(await fixturePayload(undefined, 'd'.repeat(64)), storage, '0.0.1');
  const runtimeRoot = join(storage, 'runtime');
  const activeFile = join(runtimeRoot, 'active.json');
  const rollbackFile = join(runtimeRoot, 'rollback.json');
  const prior = { formatVersion: 1, directory: exact ? installed : old };
  await writeFile(activeFile, JSON.stringify(prior));
  await writeFile(rollbackFile, JSON.stringify({ formatVersion: 1, directory: old }));
  const before = await Promise.all([activeFile, rollbackFile].map(path => readFile(path, 'utf8')));
  let stops = 0;
  let releases = 0;
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer isolated-fixture-token');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/status') {
      res.end(JSON.stringify({ version: 1, instanceId: 'isolated-fixture', origin: 'http://127.0.0.1:1', state: 'ready' }));
    } else if (req.url === '/v1/bootstrap') {
      res.end(JSON.stringify({ version: 1, launchUrl: 'http://127.0.0.1:1/?token=synthetic' }));
    } else if (req.url === '/v1/stop') {
      stops += 1;
      res.end('{}');
    } else if (req.method === 'DELETE') {
      releases += 1;
      res.writeHead(204).end();
    } else {
      assert.equal(req.method, 'PUT');
      res.end(JSON.stringify({ version: 1, expiresInMs: 60000 }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const lifecycle = join(root, 'runtime-owner');
  await mkdir(lifecycle);
  await writeFile(join(lifecycle, 'runtime.json'), JSON.stringify({
    version: 2, instanceId: 'isolated-fixture', supervisorPid: process.pid,
    controlOrigin: `http://127.0.0.1:${server.address().port}`, controlToken: 'isolated-fixture-token',
    runtime: { state: 'ready', origin: 'http://127.0.0.1:1', runtimeId: `runtime-${'c'.repeat(64)}-linux-x64`,
      ...(missingClient ? {} : { clientModule: join(running, 'client-runtime.js') }) },
  }));
  return { payload, installed, running, old, activeFile, rollbackFile, before, home: join(root, 'data'),
    owner: lifecycle,
    stops: () => stops, releases: () => releases,
    activate: () => activatePayload(payload, storage, '0.0.2', lifecycle, join(root, 'data'), 'http://127.0.0.1:1'),
  };
}

test('foreign authenticated managed runtime cannot be reused by the current source client', async t => {
  const f = await adoptionFixture(t);
  const options = { dataHome: f.home, managedHome: f.home, ownerRoot: f.owner };
  // Operator-only legacy preflight may establish the old writer, but cannot authorize a new client.
  await preflightRuntimeDataHome(f.payload, f.owner, f.home);
  await assert.rejects(guardedSourceStartup(options, async () => assert.fail('source writes')), /incompatible with this Companion source client/);
  await assert.rejects(developmentRuntimeLaunchUrl(options), /incompatible with this Companion source client/);
  const current = await RuntimeControl.fromStateFile(join(f.owner, 'runtime.json'));
  t.mock.method(RuntimeControl, 'fromStateFile', async () => current);
  await assert.rejects(connectRuntime({ extensionMode: 2, extensionUri: { fsPath: new URL('../vscode', import.meta.url).pathname } }), /managed SDK is incompatible/);
  assert.equal(f.stops(), 0);
});

test('known authenticated owner bootstraps legacy fence without restarting or modifying the home', async t => {
  const f = await adoptionFixture(t);
  const required = JSON.parse(await readFile(new URL('../runtime/dsh/upstream.json', import.meta.url), 'utf8'));
  const patches = required.patches.map(({ id, sha256, affectedModules, upstreamDiscussion }) => ({ id, sha256, affectedModules, upstreamDiscussion }));
  const patchSet = createHash('sha256');
  for (const patch of patches) patchSet.update(`${patch.id}\0${patch.sha256}\n`);
  const dsh = { upstreamRepository: required.upstream.repository, upstreamVersion: required.upstream.version,
    upstreamTag: required.upstream.tag, upstreamCommit: required.upstream.commit, upstreamTree: required.upstream.tree,
    modified: patches.length > 0, patchSetSha256: patchSet.digest('hex'), patches };
  for (const directory of [f.payload, f.installed, f.running]) {
    const path = join(directory, 'runtime-manifest.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    manifest.dsh = dsh;
    await writeFile(path, JSON.stringify(manifest));
  }
  await mkdir(f.home, { mode: 0o700 });
  await writeFile(join(f.home, 'canonical'), 'preserved', { mode: 0o600 });
  await preflightRuntimeDataHome(f.payload, f.owner, f.home);
  await checkRuntimeDataHome(f.home, await readRuntimeManifest(f.payload), async () => undefined);
  assert.equal(await readFile(join(f.home, 'canonical'), 'utf8'), 'preserved');
  const sourceOptions = { dataHome: f.home, managedHome: f.home, ownerRoot: f.owner };
  const reused = await guardedSourceStartup(sourceOptions, async () => assert.fail('source takeover must not run'));
  assert.equal(reused.reusedManagedRuntime, true);
  assert.equal(new URL(await developmentRuntimeLaunchUrl(sourceOptions)).origin, 'http://127.0.0.1:1');
  assert.equal(f.stops(), 0);
});

for (const exact of [true, false]) for (const fence of ['absent', 'different identity', 'blocked', 'malformed']) {
  test(`${exact ? 'same-store reuse' : 'cross-store adoption'} ignores ${fence} legacy compatibility metadata`, async t => {
    const f = await adoptionFixture(t, { exact });
    await mkdir(f.home, { mode: 0o700 });
    await writeFile(join(f.home, 'canonical'), 'existing-session-data', { mode: 0o600 });
    const path = join(f.owner, '..', 'data.companion-compatibility.json');
    const text = fence === 'malformed' ? 'not-json' : JSON.stringify({ formatVersion: 1,
      identity: fence === 'blocked' ? null : 'f'.repeat(64) });
    if (fence !== 'absent') await writeFile(path, text, { mode: 0o600 });
    const control = await f.activate();
    control.dispose();
    assert.equal(f.stops(), 0);
    assert.equal(await readFile(join(f.home, 'canonical'), 'utf8'), 'existing-session-data');
    if (fence === 'absent') await assert.rejects(stat(path), { code: 'ENOENT' });
    else assert.equal(await readFile(path, 'utf8'), text, 'normal activation neither reads nor rewrites an old fence');
  });
}

test('offline preparation refuses an alternate owner root for the same home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-owner-alias-'));
  roots.push(root);
  let called = false;
  await assert.rejects(prepareRuntimeDataHome(await fixturePayload(), join(root, 'other-owner'), join(root, 'home'), async () => {
    called = true;
  }), /canonical sibling runtime-owner/);
  assert.equal(called, false);
});

test('authenticated identical runtime in another store adopts local active and retains rollback without restart or artifact reads', async t => {
  const f = await adoptionFixture(t);
  assert.notEqual(f.installed, f.running);
  // Qualified installs intentionally do not read artifact bytes again, in any of the three locations.
  for (const directory of [f.payload, f.installed, f.running]) await rm(join(directory, 'dsh'));
  const control = await f.activate();
  assert.ok(control instanceof RuntimeControl);
  control.dispose();
  assert.equal(f.stops(), 0);
  assert.equal(JSON.parse(await readFile(f.activeFile, 'utf8')).directory, f.installed);
  assert.equal(JSON.parse(await readFile(f.rollbackFile, 'utf8')).directory, f.old);
  assert.ok(await stat(f.running));
});

test('cross-store attachment to a verified ready owner preserves active and rollback records during pending handover', async t => {
  const f = await adoptionFixture(t);
  await mkdir(join(f.owner, 'handover', '2ad38eed-6ee7-4924-82c8-d133abbfd71f'), { recursive: true, mode: 0o700 });
  const control = await f.activate();
  assert.ok(control instanceof RuntimeControl);
  control.dispose();
  assert.equal(f.stops(), 0);
  assert.deepEqual(await Promise.all([f.activeFile, f.rollbackFile].map(path => readFile(path, 'utf8'))), f.before);
});

for (const failure of ['artifact collision', 'header collision', 'missing manifest', 'invalid manifest', 'missing client']) {
  test(`cross-store adoption fails closed for ${failure}`, async t => {
    const f = await adoptionFixture(t, { missingClient: failure === 'missing client' });
    const manifestPath = join(f.running, 'runtime-manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (failure === 'artifact collision') manifest.artifacts[0].sha256 = 'e'.repeat(64);
    if (failure === 'header collision') manifest.launch.args.push('--different');
    if (failure === 'invalid manifest') manifest.target = 'invalid';
    if (failure === 'missing manifest') await rm(manifestPath);
    else await writeFile(manifestPath, JSON.stringify(manifest));
    await assert.rejects(f.activate(), /Cannot safely adopt the running DSH runtime with the same identity/);
    assert.equal(f.stops(), 0);
    assert.deepEqual(await Promise.all([f.activeFile, f.rollbackFile].map(path => readFile(path, 'utf8'))), f.before);
    // dispose releases only this failed connection's lease, never the backend.
    await new Promise(resolve => setImmediate(resolve));
  });
}

test('exact active pointer retains the legacy fast path without reading running manifest or artifacts', async t => {
  const f = await adoptionFixture(t, { exact: true, missingClient: true });
  for (const directory of [f.payload, f.installed]) await rm(join(directory, 'dsh'));
  await rm(join(f.running, 'runtime-manifest.json'));
  const control = await f.activate();
  control.dispose();
  assert.equal(f.stops(), 0);
  assert.deepEqual(await Promise.all([f.activeFile, f.rollbackFile].map(path => readFile(path, 'utf8'))), f.before);
});

test('runtime cleanup retains active and rollback versions without deleting DSH data', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'dsh-companion-cleanup-'));
  roots.push(storage);
  const runtimeRoot = join(storage, 'runtime');
  const versions = join(runtimeRoot, 'versions');
  const active = join(versions, 'active');
  const rollback = join(versions, 'rollback');
  const stale = join(versions, 'stale');
  const staging = join(runtimeRoot, 'staging', 'partial');
  const data = join(storage, 'dsh-home', 'sessions', 'kept');
  for (const path of [active, rollback, stale, staging, data]) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'marker'), path);
  }

  await cleanupVersions(
    runtimeRoot,
    { formatVersion: 1, directory: active },
    { formatVersion: 1, directory: rollback },
  );
  assert.equal(await readFile(join(active, 'marker'), 'utf8'), active);
  assert.equal(await readFile(join(rollback, 'marker'), 'utf8'), rollback);
  await assert.rejects(stat(stale), (error) => error?.code === 'ENOENT');
  await assert.rejects(stat(staging), (error) => error?.code === 'ENOENT');
  assert.equal(await readFile(join(data, 'marker'), 'utf8'), data);
});

test('managed profile refresh preserves the user patch document', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-companion-profile-'));
  roots.push(home);
  const profile = join(home, 'profiles', 'dsh-companion');
  await mkdir(profile, { recursive: true });
  const patch = '- id: provider\n  config:\n    enabled: true\n';
  await writeFile(join(profile, 'cordis.patch.yml'), patch);

  await ensureManagedProfile(home, ['@dsh-companion/bundle']);

  assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), patch);
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'), 'utf8')).dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@dsh-companion/bundle',
  ]);
});

test('runtime data and lifecycle ownership use one stable XDG product root', () => {
  const environment = { XDG_DATA_HOME: '/tmp/dsh-companion-xdg' };
  assert.equal(companionDataHome(environment), '/tmp/dsh-companion-xdg/dsh-companion/dsh-home');
  assert.equal(companionLifecycleRoot(environment), '/tmp/dsh-companion-xdg/dsh-companion/runtime-owner');
  assert.throws(() => companionDataHome({ XDG_DATA_HOME: 'relative' }), /must be absolute/);
});

test('native runtime installation accepts VS Code local user-data storage', () => {
  assert.equal(runtimeStoragePath({ scheme: 'file', fsPath: '/tmp/file-storage' }), '/tmp/file-storage');
  assert.equal(
    runtimeStoragePath({ scheme: 'vscode-userdata', fsPath: '/tmp/user-data-storage' }),
    '/tmp/user-data-storage',
  );
  assert.equal(runtimeStoragePath({ scheme: 'vscode-remote', fsPath: '/tmp/remote-storage' }), undefined);
  assert.throws(
    () => runtimeStoragePath({ scheme: 'vscode-userdata', fsPath: 'relative' }),
    /must be absolute/,
  );
});

test('only an Extension Development Host reuses a source runtime', async () => {
  const source = await readFile(new URL('../vscode/src/runtimeInstaller.ts', import.meta.url), 'utf8');
  assert.equal(shouldReuseSourceRuntime('source', 2), true);
  assert.equal(shouldReuseSourceRuntime('source', 1), false);
  assert.equal(shouldReuseSourceRuntime('installed-version', 2), false);
  const reuse = source.indexOf('if (shouldReuseSourceRuntime(shared?.runtimeId, context.extensionMode)) return shared;');
  const storageCheck = source.indexOf('runtimeStoragePath(context.globalStorageUri)');
  assert.ok(reuse >= 0 && storageCheck > reuse);
  assert.match(source, /manifest\.dsh\.upstreamVersion[\s\S]*upstreamCommit\.slice\(0, 8\)[\s\S]*patchSetSha256\.slice\(0, 8\)/);
});
