import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activatePayload, installPayload, prepareRuntimeDataHome, readRuntimeManifest, runtimeDataIdentity } from '../vscode/out/runtimeInstaller.js';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';
import { createOfflineSnapshot, restoreOfflineSnapshot } from '../scripts/runtime-data-upgrade.mjs';

async function payload(root, version, commit, supervisor, executable) {
  await mkdir(root, { mode: 0o700 });
  const contents = { 'supervisor.mjs': supervisor, dsh: executable, 'client-runtime.js': 'export {};\n' };
  const artifacts = [];
  for (const [file, content] of Object.entries(contents)) {
    await writeFile(join(root, file), content, { mode: 0o600 });
    artifacts.push({ file, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'), executable: file === 'dsh' });
  }
  await writeFile(join(root, 'runtime-manifest.json'), JSON.stringify({ formatVersion: 1, companionVersion: version,
    target: 'linux-x64', dsh: { upstreamRepository: 'https://github.com/deepseek-ai/deepseek-harness.git',
      upstreamVersion: version, upstreamTag: `dsh-v${version}`, upstreamCommit: commit.repeat(40), upstreamTree: commit.repeat(40),
      modified: false, patchSetSha256: createHash('sha256').digest('hex'), patches: [] },
    launch: { executable: 'dsh', args: [], profileBundles: ['@dsh-companion/bundle'] }, artifacts }), { mode: 0o600 });
  return root;
}

for (const failure of ['shutdown', 'rendezvous']) test(`ready candidate ${failure} cleanup refusal preserves both errors and blocks matching-runtime fallback`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ready-cleanup-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = join(root, 'runtime-owner');
  const home = join(root, 'home');
  const storage = join(root, 'storage');
  const old = await payload(join(root, 'old'), '0.0.1', 'a', 'export {};', '#!/bin/sh\nexit 0\n');
  const candidate = await payload(join(root, 'candidate'), '0.0.2', 'a', 'export {};', '#!/bin/sh\nexit 0\n');
  const oldInstalled = await installPayload(old, storage, '0.0.1');
  const activeFile = join(storage, 'runtime', 'active.json');
  await writeFile(activeFile, JSON.stringify({ formatVersion: 1, directory: oldInstalled }));
  const publicationError = new Error('test-owned active publication failure');
  const shutdownError = new Error('test-owned shutdown refusal');
  let discoveries = 0;
  let disposed = 0;
  let stops = 0;
  const owned = { matchesStartupOwner: () => true, async stop() { stops++; if (failure === 'shutdown') throw shutdownError; }, dispose() { disposed++; } };
  if (failure === 'rendezvous') {
    const originalStat = fsPromises.stat;
    t.mock.method(fsPromises, 'stat', async (...args) => {
      if (args[0] === join(owner, 'runtime.json')) throw shutdownError;
      return originalStat(...args);
    });
  }
  t.mock.method(RuntimeControl, 'fromStateFile', async () => ++discoveries === 1 ? undefined : owned);
  const rename = fsPromises.rename;
  t.mock.method(fsPromises, 'rename', async (source, destination) => {
    if (destination === activeFile) throw publicationError;
    return rename(source, destination);
  });
  await assert.rejects(activatePayload(candidate, storage, '0.0.2', owner, home, 'http://127.0.0.1:1'), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, publicationError);
    assert.deepEqual(error.errors, [publicationError, shutdownError]);
    assert.match(error.message, /previous runtime restart is blocked/);
    return true;
  });
  assert.equal(stops, 1);
  assert.equal(disposed, 1);
  assert.equal(discoveries, 2, 'no previous runtime startup or discovery after unverified cleanup');
  assert.equal(JSON.parse(await readFile(activeFile, 'utf8')).directory, oldInstalled);
});

test('early progress failure waits for owned initial publication, cancels startup, and preserves original error', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-early-startup-failure-'));
  const owner = join(root, 'runtime-owner');
  const home = join(root, 'home');
  await mkdir(owner, { mode: 0o700 });
  const stateFile = join(owner, 'runtime.json');
  t.after(async () => {
    try {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      await RuntimeControl.stopStartingSupervisor(stateFile, { supervisorPid: state.supervisorPid,
        runtimeId: state.runtime.runtimeId, clientModule: state.runtime.clientModule, origin: state.runtime.origin });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rm(root, { recursive: true, force: true });
  });
  const module = new URL('../vscode/runtime/supervisor.mjs', import.meta.url).href;
  const candidate = await payload(join(root, 'candidate'), '0.0.1', 'a',
    `import {readFile} from 'node:fs/promises'; import {RuntimeSupervisor} from ${JSON.stringify(module)}; const supervisor=new RuntimeSupervisor(JSON.parse(await readFile(process.argv[2],'utf8'))); await supervisor.start(); await supervisor.wait();`,
    '#!/usr/bin/env node\nsetInterval(()=>{},1000);\n');
  const original = new Error('test-owned early progress failure');
  await assert.rejects(activatePayload(candidate, join(root, 'storage'), '0.0.1', owner, home, 'http://127.0.0.1:1', phase => {
    if (phase === 'waiting') throw original;
  }), error => error === original);
  await assert.rejects(stat(stateFile), { code: 'ENOENT' });
});

test('real candidate writes data then never becomes ready; authenticated timeout cancellation drains its writer without old restart', { timeout: 100_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-startup-failure-'));
  const owner = join(root, 'runtime-owner');
  const home = join(root, 'home');
  const storage = join(root, 'storage');
  await mkdir(owner, { mode: 0o700 });
  const stateFile = join(owner, 'runtime.json');
  t.after(async () => {
    try {
      const state = JSON.parse(await readFile(stateFile, 'utf8'));
      await RuntimeControl.stopStartingSupervisor(stateFile, { supervisorPid: state.supervisorPid,
        runtimeId: state.runtime.runtimeId, clientModule: state.runtime.clientModule, origin: state.runtime.origin });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await rm(root, { recursive: true, force: true });
  });
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  const oldMarker = join(root, 'old-started');
  const old = await payload(join(root, 'old'), '0.0.1', 'a',
    `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(oldMarker)}, 'unsafe-old-restart');`, '#!/bin/sh\nexit 0\n');
  const oldIdentity = runtimeDataIdentity(await readRuntimeManifest(old));
  await mkdir(home, { mode: 0o700 });
  const snapshot = join(root, 'snapshot');
  await createOfflineSnapshot(home, snapshot, oldIdentity);
  const oldInstalled = await installPayload(old, storage, '0.0.1');
  await writeFile(join(storage, 'runtime', 'active.json'), JSON.stringify({ formatVersion: 1, directory: oldInstalled }));
  const supervisorModule = new URL('../vscode/runtime/supervisor.mjs', import.meta.url).href;
  const candidate = await payload(join(root, 'candidate'), '0.0.2', 'b',
    `import {readFile} from 'node:fs/promises';\nimport {RuntimeSupervisor} from ${JSON.stringify(supervisorModule)};\nconst config=JSON.parse(await readFile(process.argv[2],'utf8'));\nconst supervisor=new RuntimeSupervisor({...config,startupTimeoutMs:120000});\nawait supervisor.start(); await supervisor.wait();\n`,
    '#!/usr/bin/env node\nconst fs=require("node:fs"); const path=require("node:path"); fs.writeFileSync(path.join(process.env.DSH_HOME,"candidate-event"),JSON.stringify({event:"new-required-event",pid:process.pid})); setInterval(()=>{},1000);\n');
  await assert.rejects(activatePayload(candidate, storage, '0.0.2', owner, home, origin), /Managed DSH runtime did not become ready/);
  const event = JSON.parse(await readFile(join(home, 'candidate-event'), 'utf8'));
  assert.equal(event.event, 'new-required-event');
  assert.throws(() => process.kill(event.pid, 0), { code: 'ESRCH' });
  await assert.rejects(stat(stateFile), { code: 'ENOENT' });
  await assert.rejects(stat(oldMarker), { code: 'ENOENT' });
  // Optional offline restoration remains available after cleanup; it is not a normal activation prerequisite.
  await prepareRuntimeDataHome(old, owner, home, () => restoreOfflineSnapshot(home, snapshot, oldIdentity));
  await assert.rejects(stat(join(home, 'candidate-event')), { code: 'ENOENT' });
});
