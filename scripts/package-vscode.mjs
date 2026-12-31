#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { preparePairedCompanion } from '../runtime/dsh/scripts/compile-paired.mjs';
import { loadUpstreamManifest, patchSetSha256 } from '../runtime/dsh/scripts/manifest.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeFingerprint } from '../runtime/dsh/scripts/fingerprint.mjs';
import { createVsix } from './create-vsix.mjs';
import { reuseOrBuildRuntime } from './runtime-cache.mjs';
import { assertRuntimeCacheIdentity } from './runtime-cache-identity.mjs';

// Child tooling must not inherit Node preload hooks, including version/fingerprint probes.
delete process.env.NODE_OPTIONS;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensionRoot = join(root, 'vscode');
const runtimeCacheRoot = join(root, 'build', 'runtime-cache');

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function run(command, args, options = {}) {
  const env = { ...(options.env ?? process.env) };
  delete env.NODE_OPTIONS;
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    ...options,
    env,
  });
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 'unknown'}`);
  }
}

const workspaceManifest = readJson(join(root, 'package.json'));
const extensionManifestPath = join(extensionRoot, 'package.json');
const extensionManifest = readJson(extensionManifestPath);
if (workspaceManifest.version !== '0.0.0' || extensionManifest.version !== '0.0.0') {
  throw new Error('source manifests must keep the neutral version 0.0.0');
}

const version = execFileSync(process.execPath, [join(root, 'scripts', 'version.mjs')], {
  cwd: root,
  encoding: 'utf8',
}).trim();
const dshSource = process.env.DSH_COMPANION_DSH_SOURCE;
if (dshSource === undefined || dshSource.length === 0) {
  throw new Error('DSH_COMPANION_DSH_SOURCE must name an exact DSH Git checkout');
}
// Version resolution and fingerprints always use the clean original checkout, never the paired copy.
const runtimeId = assertRuntimeCacheIdentity(await runtimeFingerprint(resolve(root, dshSource)),
  process.env.DSH_COMPANION_EXPECTED_RUNTIME_ID);
const buildRoot = join(root, 'build');
await mkdir(buildRoot, { recursive: true });
const qualification = await mkdtemp(join(buildRoot, 'package-qualification-'));
let paired;
try {
  const prepared = process.env.DSH_COMPANION_PREPARED_TARGET === undefined
    ? join(qualification, 'target') : resolve(process.env.DSH_COMPANION_PREPARED_TARGET);
  if (process.env.DSH_COMPANION_PREPARED_TARGET === undefined) {
    run(process.execPath, [join(root, 'runtime/dsh/scripts/prepare.mjs'), '--source', resolve(root, dshSource), '--output', prepared]);
    run('pnpm', ['install', '--frozen-lockfile'], { cwd: prepared });
    run('pnpm', ['run', 'build'], { cwd: prepared });
  }
  const upstream = await loadUpstreamManifest();
  const provenance = readJson(join(prepared, '.dsh-companion-runtime-source.json'));
  if (provenance.upstream?.commit !== upstream.upstream.commit || provenance.upstream?.tree !== upstream.upstream.tree
    || provenance.patchSetSha256 !== patchSetSha256(upstream)) {
    throw new Error('Packaging target provenance differs from the pinned patched runtime');
  }
  const env = { ...process.env, DSH_COMPANION_DSH_SOURCE: prepared };
  delete env.NODE_OPTIONS;
  paired = await preparePairedCompanion(prepared, root, env);
  run('pnpm', ['run', 'test'], { cwd: paired.root, env });
  run('pnpm', ['run', 'test:remote'], { cwd: paired.root, env });
  run(process.execPath, [join(prepared, 'node_modules/typescript/bin/tsc'), '-p',
    join(paired.root, 'tests/client-sdk.tsconfig.json')], { cwd: paired.root, env });
  const { verifyPayload } = await import(pathToFileURL(join(paired.root, 'vscode/out/runtimeInstaller.js')).href);
  const verifiedRuntime = async (payload, expectedId) => {
    const manifest = await verifyPayload(payload);
    if (manifest.formatVersion !== 2 || manifest.runtimeId !== expectedId) {
      throw new Error('Cached runtime identity does not match its content-addressed directory');
    }
  };
  const { payload: runtimePayload, reused } = await reuseOrBuildRuntime(runtimeCacheRoot, runtimeId, verifiedRuntime,
    async (output, id) => run(process.execPath, [
      join(root, 'runtime', 'dsh', 'scripts', 'build-linux.mjs'),
      '--source', resolve(root, dshSource),
      '--output', output,
      '--runtime-id', id,
    ]));
  if (!existsSync(join(runtimePayload, 'runtime-manifest.json'))) throw new Error('Verified Runtime cache payload is missing');
  if (reused) console.log(`Reusing verified DSH Companion runtime ${runtimeId}`);
  run(process.execPath, [
    join(paired.root, 'scripts', 'smoke-managed-runtime.mjs'),
    '--payload', runtimePayload,
  ], { cwd: paired.root, env });
  // These smokes own isolated homes and loopback model/gateway fixtures, never production providers.
  for (const [script, options] of [
    ['smoke-image-tools-runtime.mjs', []],
    ['smoke-fork-inbox-isolation.mjs', []],
    ['smoke-session-messaging.mjs', []],
    ['smoke-background-activity.mjs', ['--subagent']],
    ['smoke-runtime-restart.mjs', []],
    ['smoke-remote-runtime.mjs', ['--managed-remote']],
  ]) {
    run(process.execPath, [join(paired.root, 'scripts', script), '--payload', runtimePayload, ...options],
      { cwd: paired.root, env });
  }
  await createVsix({ version, runtimePayload, runtimeId, sourceRoot: paired.root, artifactRoot: root, dshSourceRoot: prepared });
} finally {
  await paired?.dispose();
  // Only remove the unique directory allocated by this invocation, never an externally supplied target.
  await rm(qualification, { recursive: true, force: true });
}
