#!/usr/bin/env node
/** Offline-only snapshot/preparation tooling. Never stops owners or logs data/config values. */
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = () => { throw new Error('Unsafe or inconsistent offline snapshot'); };
const inside = (parent, child) => { const p = relative(parent, child); return p === '' || (!p.startsWith('..') && !isAbsolute(p)); };

async function canonicalPath(path, existing = true) {
  if (!isAbsolute(path) || resolve(path) !== path) fail();
  const actual = existing ? await realpath(path) : join(await realpath(dirname(path)), path.slice(dirname(path).length + 1));
  // Reject symlinked paths and ancestors, not just leaf links.
  if (actual !== path) fail();
  return actual;
}

export async function inventoryTree(root) {
  const result = [];
  async function walk(path, name) {
    const before = await lstat(path);
    if (!before.isDirectory() && !before.isFile()) fail();
    const entry = { path: name, mode: before.mode & 0o777, kind: before.isDirectory() ? 'directory' : 'file' };
    // Special permission semantics are not silently discarded by this file-tree snapshot format.
    if (before.mode & 0o7000) fail();
    if (before.isFile()) {
      entry.bytes = before.size;
      entry.sha256 = digest(await readFile(path));
      const after = await lstat(path);
      if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) fail();
    }
    result.push(entry);
    if (before.isDirectory()) for (const child of (await readdir(path)).sort()) await walk(join(path, child), name ? `${name}/${child}` : child);
  }
  await walk(root, '');
  return result;
}

const privateInventory = entries => entries.map(entry => ({ ...entry, mode: entry.mode & 0o700 }));
async function applyModes(root, entries, privateCopy) {
  // Children first: restrictive directory modes must not prevent visiting their descendants.
  for (const entry of [...entries].reverse()) await chmod(join(root, entry.path), privateCopy ? entry.mode & 0o700 : entry.mode);
}
async function requirePrivateHomeRoot(root) {
  const info = await lstat(root);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) fail();
}

export async function createOfflineSnapshot(dataHome, snapshot, sourceIdentity) {
  await canonicalPath(dataHome);
  await canonicalPath(snapshot, false);
  if (inside(dataHome, snapshot) || inside(snapshot, dataHome) || !/^[a-f0-9]{64}$/.test(sourceIdentity)) fail();
  await requirePrivateHomeRoot(dataHome);
  const before = await inventoryTree(dataHome);
  await mkdir(snapshot, { mode: 0o700 }); // Must be absent; partial snapshots are never overwritten.
  await cp(dataHome, join(snapshot, 'home'), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  if (JSON.stringify(before) !== JSON.stringify(await inventoryTree(join(snapshot, 'home')))) fail();
  await applyModes(join(snapshot, 'home'), before, true);
  if (JSON.stringify(privateInventory(before)) !== JSON.stringify(await inventoryTree(join(snapshot, 'home')))
    || JSON.stringify(before) !== JSON.stringify(await inventoryTree(dataHome))) fail();
  await writeFile(join(snapshot, 'inventory.json'), `${JSON.stringify({ formatVersion: 2, sourceIdentity, entries: before })}\n`, { mode: 0o600, flag: 'wx' });
  await validateOfflineSnapshot(snapshot, sourceIdentity);
}

export async function validateOfflineSnapshot(snapshot, expectedIdentity) {
  await canonicalPath(snapshot);
  if ((await lstat(snapshot)).mode & 0o077) fail();
  const inventoryPath = join(snapshot, 'inventory.json');
  const metadata = await lstat(inventoryPath);
  if (!metadata.isFile() || (metadata.mode & 0o077)) fail();
  const value = JSON.parse(await readFile(inventoryPath, 'utf8'));
  if (value.formatVersion !== 2 || value.sourceIdentity !== expectedIdentity || !Array.isArray(value.entries)
    || value.entries.some(entry => !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)
    || value.entries[0]?.path !== '' || value.entries[0]?.mode !== 0o700
    || JSON.stringify(privateInventory(value.entries)) !== JSON.stringify(await inventoryTree(join(snapshot, 'home')))) fail();
  return value;
}

export async function restoreOfflineSnapshot(dataHome, snapshot, expectedIdentity) {
  await canonicalPath(dataHome);
  await canonicalPath(snapshot);
  if (inside(dataHome, snapshot) || inside(snapshot, dataHome)) fail();
  await requirePrivateHomeRoot(dataHome);
  const inventory = await validateOfflineSnapshot(snapshot, expectedIdentity);
  const staging = `${dataHome}.restore-${randomUUID()}`;
  const retained = `${dataHome}.before-restore-${randomUUID()}`;
  await cp(join(snapshot, 'home'), staging, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  if (JSON.stringify(privateInventory(inventory.entries)) !== JSON.stringify(await inventoryTree(staging))) fail();
  await applyModes(staging, inventory.entries, false);
  if (JSON.stringify(inventory.entries) !== JSON.stringify(await inventoryTree(staging))) fail();
  // Retain the candidate-mutated tree for manual recovery; never delete authoritative data here.
  await rename(dataHome, retained);
  await rename(staging, dataHome);
  await validateOfflineSnapshot(snapshot, expectedIdentity);
  if (JSON.stringify(inventory.entries) !== JSON.stringify(await inventoryTree(dataHome))) fail();
}

export async function runOfflineUpgrade(config) {
  if (!config || !['prepare-upgrade', 'restore'].includes(config.operation)
    || config.allExternalWritersStopped !== true || config.independentOfflineOperator !== true) {
    throw new Error('Explicit independent operator and stopped external-writer contract required');
  }
  for (const key of ['payload', 'sourcePayload', 'ownerRoot', 'dataHome', 'snapshot']) {
    if (typeof config[key] !== 'string') fail();
    await canonicalPath(config[key], key !== 'snapshot' || config.operation === 'restore');
  }
  if (inside(config.dataHome, config.ownerRoot) || inside(config.snapshot, config.ownerRoot)
    || inside(config.ownerRoot, config.dataHome) || inside(config.ownerRoot, config.snapshot)
    || inside(config.dataHome, config.payload) || inside(config.dataHome, config.sourcePayload)
    || inside(config.snapshot, config.payload) || inside(config.snapshot, config.sourcePayload)) fail();
  const { prepareRuntimeDataHome, verifyPayload, runtimeDataIdentity } = await import('../vscode/out/runtimeInstaller.js');
  const source = await verifyPayload(config.sourcePayload);
  const target = await verifyPayload(config.payload);
  const sourceIdentity = runtimeDataIdentity(source);
  const targetIdentity = runtimeDataIdentity(target);
  // Source provenance is checked by the API under the manager lock, not before acquiring it.
  await prepareRuntimeDataHome(config.payload, config.ownerRoot, config.dataHome, async () => {
    if (config.operation === 'prepare-upgrade') await createOfflineSnapshot(config.dataHome, config.snapshot, sourceIdentity);
    else await restoreOfflineSnapshot(config.dataHome, config.snapshot, targetIdentity);
  }, config.operation === 'prepare-upgrade' ? sourceIdentity : undefined);
  return { prepared: true, activated: false, operation: config.operation };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--config') throw new Error('Usage: runtime-data-upgrade.mjs --config <private-config>');
    const path = await canonicalPath(resolve(process.argv[3]));
    const info = await lstat(path);
    if (!info.isFile() || info.mode & 0o077) fail();
    const result = await runOfflineUpgrade(JSON.parse(await readFile(path, 'utf8')));
    console.log(JSON.stringify(result));
  } catch {
    // Errors can carry filesystem paths or source content; do not expose them on a live terminal.
    console.error('Offline runtime data preparation failed; keep writers stopped and inspect privately.');
    process.exitCode = 1;
  }
}
