/** Shared-home source startup is deliberately unsupported until source provenance is qualified. */
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDevelopmentRuntimeCompatibility, readRuntimeManifest, withManagerLock } from '../vscode/out/runtimeInstaller.js';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';

async function requireCurrentCompanionRuntime(clientModule) {
  const running = await readRuntimeManifest(dirname(clientModule));
  const required = JSON.parse(await readFile(new URL('../runtime/dsh/upstream.json', import.meta.url), 'utf8'));
  const samePatches = Array.isArray(required.patches) && running.dsh.patches.length === required.patches.length
    && running.dsh.patches.every((patch, index) => patch.id === required.patches[index].id
      && patch.sha256 === required.patches[index].sha256);
  if (running.dsh.upstreamRepository !== required.upstream?.repository
    || running.dsh.upstreamCommit !== required.upstream?.commit || running.dsh.upstreamTree !== required.upstream?.tree
    || !samePatches) {
    throw new Error('Running managed runtime is incompatible with this Companion source client. Qualify a coordinated snapshot upgrade or use a new isolated source home.');
  }
}

export async function developmentRuntimeLaunchUrl({ dataHome, managedHome, ownerRoot }) {
  const current = await RuntimeControl.fromStateFile(join(ownerRoot, 'runtime.json'));
  if (current === undefined) throw new Error('Development runtime is not ready');
  try {
    if (dataHome === managedHome) {
      if (!current.clientModule || !isAbsolute(current.clientModule) || current.runtimeId === 'source') {
        throw new Error('Shared-home browser launch requires a qualified managed runtime');
      }
      await requireCurrentCompanionRuntime(current.clientModule);
    } else if (current.runtimeId !== 'source' || current.origin !== 'http://127.0.0.1:3081') {
      throw new Error('Isolated source browser launch has unexpected runtime authority');
    }
    if (dataHome !== managedHome) {
      await assertDevelopmentRuntimeCompatibility(current, fileURLToPath(new URL('../vscode', import.meta.url)), true);
    }
    const url = new URL(await current.bootstrapUrl());
    if (url.origin !== current.origin || url.pathname !== '/' || !url.searchParams.has('token')) {
      throw new Error('Development runtime returned an invalid launch authority');
    }
    return url.href;
  } finally { current.dispose(); }
}

export async function guardedSourceStartup({ dataHome, managedHome, ownerRoot, sourceCheckoutVersion }, startIsolated) {
  if (!isAbsolute(dataHome) || resolve(dataHome) !== dataHome || ownerRoot !== join(dirname(dataHome), 'runtime-owner')) {
    throw new Error('Source startup requires canonical absolute home and sibling runtime-owner');
  }
  if (dataHome === managedHome) {
    const current = await RuntimeControl.fromStateFile(join(ownerRoot, 'runtime.json'));
    if (current === undefined) throw new Error('Shared-home source takeover is blocked. Use DSH_COMPANION_ISOLATED_SOURCE_HOME with a new empty private home.');
    try {
      if (current.runtimeId === 'source' || !current.clientModule || !isAbsolute(current.clientModule)) {
        throw new Error('Unqualified source runtime cannot authorize shared-home startup. Use a new isolated home.');
      }
      // Qualify the authenticated executing payload, not the mutable source checkout. No restart/profile sync.
      await requireCurrentCompanionRuntime(current.clientModule);
      return { reusedManagedRuntime: true };
    } finally { current.dispose(); }
  }
  const requiredSource = JSON.parse(await readFile(new URL('../runtime/dsh/upstream.json', import.meta.url), 'utf8'));
  if (typeof sourceCheckoutVersion !== 'string' || sourceCheckoutVersion !== requiredSource.upstream?.version) {
    throw new Error('Source checkout version is incompatible with this Companion client; prepare the pinned source checkout before isolated startup');
  }
  const relation = relative(dirname(managedHome), dataHome);
  if (relation === '' || (!relation.startsWith('..') && !isAbsolute(relation))) {
    throw new Error('Isolated source home must be outside the managed product root');
  }
  if (await realpath(dirname(dataHome)) !== dirname(dataHome)) throw new Error('Source home parent must not use symbolic links');
  try {
    if (!(await lstat(dataHome)).isDirectory() || await realpath(dataHome) !== dataHome || (await readdir(dataHome)).length) {
      throw new Error('Source startup requires a new empty isolated home; existing data is never migrated implicitly');
    }
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  try {
    if (await realpath(ownerRoot) !== ownerRoot) throw new Error('Source owner root must not use symbolic links');
  } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  await withManagerLock(ownerRoot, async () => {
    // Recheck under the only permitted manager lock, before profile/config/runtime writes.
    try { if ((await readdir(dataHome)).length) throw new Error('Isolated source home is no longer empty'); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const state = await readFile(join(ownerRoot, 'runtime.json'), 'utf8').catch(error => {
      if (error?.code === 'ENOENT') return undefined;
      throw error;
    });
    if (state !== undefined) throw new Error('Source startup refuses existing or unresolved isolated ownership');
    await mkdir(dataHome, { recursive: true, mode: 0o700 });
    await startIsolated();
  });
  return { reusedManagedRuntime: false };
}
