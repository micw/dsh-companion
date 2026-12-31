#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DshClient } from '../vscode/out/dshClient.js';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';
import { activateWithHandover } from '../vscode/out/runtimeHandoverActivation.js';
import { ensureManagedProfile, installPayload, runtimeIdentity, verifyPayload } from '../vscode/out/runtimeInstaller.js';

const usage = `Usage: node scripts/smoke-planned-runtime-handover.mjs \\
  --source-payload <directory> --candidate-payload <directory> \\
  --source-overlay <file> --candidate-overlay <file> [--fixture <module>]

Use distinct experimental format-2 managed payloads containing the patched DSH
AgentLoop and built @dsh-companion/runtime-handover. Both launches apply the
trusted source overlay to register the bridge. The candidate also applies the
trusted candidate overlay to arm AgentLoop startupClosed before admission.
The default fixture seeds a real keyless request against a loopback model and
checks ordinary admission refusal and exactly-once continuation in the same
Session. A custom module may export createFixture() returning seed,
assertStartupClosed, assertRecovered, and close. No launcher credentials are
passed to the fixture.`;
const { values } = parseArgs({ options: {
  'source-payload': { type: 'string' }, 'candidate-payload': { type: 'string' },
  'source-overlay': { type: 'string' }, 'candidate-overlay': { type: 'string' },
  fixture: { type: 'string' }, help: { type: 'boolean' },
}, strict: true });
if (values.help) {
  console.log(usage);
} else if (['source-payload', 'candidate-payload', 'source-overlay', 'candidate-overlay']
  .some(key => !values[key])) {
  console.error(usage);
  process.exitCode = 2;
} else {
  await smoke();
}

async function smoke() {
  let phase = 'validate inputs';
  let root;
  let ready;
  let launch;
  let preserve = false;
  let fixture;
  try {
    const paths = await Promise.all(['source-payload', 'candidate-payload'].map(key => realpath(values[key])));
    const manifests = await Promise.all(paths.map(verifyPayload));
    assert.ok(manifests.every(manifest => manifest.formatVersion === 2));
    assert.notEqual(runtimeIdentity(manifests[0]), runtimeIdentity(manifests[1]));
    const overlays = await Promise.all(['source-overlay', 'candidate-overlay'].map(key => readFile(resolve(values[key]), 'utf8')));
    const module = await import(values.fixture === undefined ? './smoke-planned-runtime-handover-fixture.mjs'
      : pathToFileURL(resolve(values.fixture)).href);
    fixture = await module.createFixture();
    for (const name of ['seed', 'assertStartupClosed', 'assertRecovered', 'close']) assert.equal(typeof fixture[name], 'function');
    root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-planned-handover-smoke-')));
    const home = join(root, 'home');
    const storage = join(root, 'extension');
    const owner = join(root, 'runtime-owner');
    const dataHome = join(root, 'dsh-home');
    const handoverRoot = join(owner, 'handover');
    const stateFile = join(owner, 'runtime.json');
    const activeRecord = join(storage, 'runtime', 'active.json');
    await Promise.all([home, owner].map(directory => mkdir(directory, { mode: 0o700 })));
    const origin = `http://127.0.0.1:${await freePort()}`;
    const installed = await Promise.all(paths.map(path => installPayload(path, storage, '0.0.0')));
    const publishActive = async directory => {
      const temporary = `${activeRecord}.${randomUUID()}`;
      await writeFile(temporary, JSON.stringify({ formatVersion: 1, directory }), { mode: 0o600, flag: 'wx' });
      await rename(temporary, activeRecord);
    };
    async function start(index, deploymentId, transactionId) {
      const directory = installed[index];
      const manifest = manifests[index];
      await ensureManagedProfile(dataHome, manifest.launch.profileBundles);
      const commonOverlay = join(owner, `${deploymentId}.patch.yml`);
      await writeFile(commonOverlay, overlays[0], { mode: 0o600, flag: 'wx' });
      const overlayArgs = ['--patch', commonOverlay];
      if (index === 1) {
        const fenceOverlay = join(owner, `${deploymentId}.fence.patch.yml`);
        await writeFile(fenceOverlay, overlays[1], { mode: 0o600, flag: 'wx' });
        overlayArgs.push('--patch', fenceOverlay);
      }
      const configPath = join(owner, `${deploymentId}.json`);
      const clientModule = join(directory, 'client-runtime.js');
      const runtimeId = runtimeIdentity(manifest);
      await writeFile(configPath, JSON.stringify({
        version: 1, stateFile, origin, clientModule, runtimeId, cwd: storage,
        command: join(directory, manifest.launch.executable),
        // The CLI forwards all remaining flags after the first app flag such as --no-open.
        args: [...overlayArgs, ...manifest.launch.args, '--port', new URL(origin).port],
        environment: {
          DSH_HOME: dataHome, DSH_TELEMETRY_DISABLED: '1',
          DSH_COMPANION_HANDOVER_ROOT: handoverRoot,
          DSH_COMPANION_DEPLOYMENT_ID: deploymentId,
          DSH_COMPANION_DEPLOYMENT_DIRECTORY: directory,
          DSH_COMPANION_ACTIVE_RECORD: activeRecord,
          ...(transactionId === undefined ? {} : { DSH_COMPANION_HANDOVER_TRANSACTION_ID: transactionId }),
        },
      }), { mode: 0o600, flag: 'wx' });
      const child = spawn(process.execPath, [join(directory, 'supervisor.mjs'), configPath], {
        cwd: storage, stdio: 'ignore',
        env: { HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
          TMPDIR: root, PATH: process.env.PATH, LANG: 'C.UTF-8' },
      });
      launch = { child, expectation: { supervisorPid: child.pid, runtimeId, clientModule, origin }, stateFile, exited: false };
      const attempt = launch;
      child.on('exit', () => { attempt.exited = true; });
      child.on('error', () => { attempt.exited = true; });
      const deadline = Date.now() + 70_000;
      while (!attempt.exited && Date.now() < deadline) {
        const control = await RuntimeControl.fromStateFile(stateFile).catch(() => undefined);
        if (control) {
          if (!control.matchesStartupOwner(child.pid, runtimeId, clientModule, origin)
            || control.deploymentId !== deploymentId) {
            control.dispose();
            throw new Error('Unexpected isolated supervisor identity');
          }
          ready = control;
          return control;
        }
        await delay(100);
      }
      throw new Error('Isolated supervisor did not become ready');
    }

    phase = 'seed running Session on capable source';
    const sourceId = randomUUID();
    const source = await start(0, sourceId);
    await publishActive(installed[0]);
    const { sessionId } = await fixture.seed(await ownerTools(source, storage));
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0);
    phase = 'prepare and move ownership';
    const candidate = await activateWithHandover({
      root: handoverRoot, activeRecord, source, sourceDeploymentId: sourceId, targetDirectory: installed[1],
      async stopAndVerifySource() {
        const transactionId = (await readdir(handoverRoot)).find(name => /^[a-f0-9-]{36}$/u.test(name));
        const prepared = JSON.parse(await readFile(join(handoverRoot, transactionId, 'prepared.json'), 'utf8'));
        assert.equal(prepared.checkpoints.filter(checkpoint => checkpoint.sessionId === sessionId).length, 1);
        await source.stopAndVerifyExit(stateFile);
        source.dispose();
        ready = undefined;
        launch = undefined;
      },
      async startCandidate(deploymentId, transactionId) {
        assert.notEqual(deploymentId, sourceId);
        const control = await start(1, deploymentId, transactionId);
        fixture.expectCandidateCommit?.(join(handoverRoot, transactionId, 'committing.json'));
        phase = 'assert candidate startup fence before publication';
        await fixture.assertStartupClosed({ ...await ownerTools(control, storage), sessionId });
        assert.equal(JSON.parse(await readFile(activeRecord, 'utf8')).directory, installed[0]);
        phase = 'publish and commit candidate';
        return control;
      },
      publishActive: () => publishActive(installed[1]),
      // Keep the lease for verified shutdown even if the isolated transaction fails.
      releaseCandidate: () => {},
    });
    phase = 'verify committed recovery';
    assert.equal(JSON.parse(await readFile(activeRecord, 'utf8')).directory, installed[1]);
    await fixture.assertRecovered({ ...await ownerTools(candidate, storage), sessionId });
    phase = 'tear down isolated runtime';
    await candidate.stopAndVerifyExit(stateFile);
    candidate.dispose();
    ready = undefined;
    launch = undefined;
    console.log('Isolated planned runtime handover smoke passed');
  } catch {
    // Backend errors and test fixture assertions can include raw response data.
    console.error(`Isolated planned runtime handover smoke failed during: ${phase}`);
    process.exitCode = 1;
  } finally {
    if (ready && launch) {
      try { await ready.stopAndVerifyExit(launch.stateFile); launch = undefined; }
      catch { preserve = true; }
      finally { ready.dispose(); }
    } else if (launch?.expectation.supervisorPid !== undefined) {
      try {
        await RuntimeControl.stopStartingSupervisor(launch.stateFile, { ...launch.expectation, exited: launch.exited });
        const deadline = Date.now() + 15_000;
        while (!launch.exited && Date.now() < deadline) await delay(50);
        preserve = !launch.exited;
      } catch { preserve = true; }
    }
    await fixture?.close().catch(() => {
      console.error('Isolated model fixture cleanup failed');
      process.exitCode = 1;
    });
    if (root && !preserve) await rm(root, { recursive: true, force: true });
    if (preserve) {
      launch?.child.unref();
      console.error('Could not confirm isolated supervisor shutdown; temporary state was retained');
      process.exitCode = 1;
    }
  }
}

async function ownerTools(control, cwd) {
  const url = new URL(await control.bootstrapUrl());
  assert.equal(url.origin, control.origin);
  const exchange = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
  const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0];
  if (exchange.status !== 303 || !cookie) throw new Error('Owner authentication failed');
  const rpc = async (method, args) => {
    if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/u.test(method)) throw new Error('Invalid fixture RPC method');
    const rpcId = randomUUID();
    const response = await fetch(new URL(`/api/${method}`, control.origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', cookie, origin: control.origin },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
    });
    if (!response.ok) throw new Error('Fixture RPC transport failed');
    const message = await response.json();
    if (message?.type !== 'server-response' || message.rpcId !== rpcId || typeof message.result?.ok !== 'boolean') {
      throw new Error('Uncorrelated fixture RPC result');
    }
    return message.result;
  };
  return {
    cwd, rpc,
    async connect(sink) { return DshClient.connect(cookie, cwd, sink, undefined, control.clientModule, control.origin); },
    async connectGraph() {
      const sdk = await import(pathToFileURL(control.clientModule).href);
      return (sdk.DshWebClient ?? sdk.default?.DshWebClient).connect({ origin: control.origin, cookie });
    },
  };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  return port;
}
