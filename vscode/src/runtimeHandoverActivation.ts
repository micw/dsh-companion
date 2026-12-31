import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createRuntimeHandover, type HandoverIntent } from './runtimeHandover';

type Runtime = Parameters<ReturnType<typeof createRuntimeHandover>['prepare']>[0];
const transactionName = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function marker(directory: string, file: string, intent: HandoverIntent): Promise<void> {
  const temporary = join(directory, `.handover-${randomUUID()}`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify({ formatVersion: 1, protocolVersion: 1, ...intent }));
      await handle.sync();
    } finally { await handle.close(); }
    await link(temporary, join(directory, file));
    await syncDirectory(directory);
  } finally { await unlink(temporary); }
}

/** Unresolved transactions block replacement, not attachment to an already-selected ready owner. */
export async function hasPendingHandover(root: string): Promise<boolean> {
  let entries: string[];
  try { entries = await readdir(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  for (const name of entries) {
    if (!transactionName.test(name)) continue;
    let settled = false;
    try { settled = (await lstat(join(root, name, 'settled.json'))).isFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!settled) return true;
  }
  return false;
}

export async function assertNoPendingHandover(root: string): Promise<void> {
  if (await hasPendingHandover(root)) throw new Error('Unresolved DSH planned handover blocks runtime replacement');
}

/** Run under the manager lock. No stop on uncertain prepare and no compensating restart on failure. */
export async function activateWithHandover<T extends Runtime>(options: {
  root: string;
  activeRecord: string;
  source: Runtime;
  sourceDeploymentId: string;
  targetDirectory: string;
  stopAndVerifySource(): Promise<void>;
  startCandidate(deploymentId: string, transactionId: string): Promise<T>;
  publishActive(): Promise<void>;
  releaseCandidate(candidate: T): void;
}): Promise<T> {
  const intent = {
    transactionId: randomUUID(), sourceDeploymentId: options.sourceDeploymentId,
    targetDeploymentId: randomUUID(), targetDirectory: options.targetDirectory,
  };
  const handover = createRuntimeHandover(intent);
  await mkdir(options.root, { recursive: true, mode: 0o700 });
  const info = await lstat(options.root);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()
    || await realpath(options.root) !== options.root) throw new Error('Invalid DSH planned handover storage');
  await syncDirectory(join(options.root, '..'));
  await assertNoPendingHandover(options.root);
  const probe = await handover.status(options.source);
  if (probe.capability !== 'supported' || probe.status.state !== 'absent') {
    throw new Error('Running DSH does not qualify for planned handover');
  }
  const directory = join(options.root, intent.transactionId);
  await mkdir(directory, { mode: 0o700 });
  await syncDirectory(options.root);
  await marker(directory, 'intent.json', intent);
  const prepared = await handover.prepare(options.source);
  await options.stopAndVerifySource();
  await marker(directory, 'source-stopped.json', intent);
  const candidate = await options.startCandidate(intent.targetDeploymentId, intent.transactionId);
  try {
    const status = await handover.status(candidate);
    if (status.capability !== 'supported' || status.status.state !== 'prepared'
      || status.status.checkpointCount !== prepared.checkpointCount) {
      throw new Error('Candidate DSH did not confirm the prepared handover');
    }
    await options.publishActive();
    const committed = await handover.commitAfterPublication(candidate, options.activeRecord).catch(async error => {
      // The reply may have been lost. Only the same candidate's authenticated,
      // transaction-bound committed status can settle this; never send commit twice.
      const confirmation = await handover.status(candidate).catch(() => undefined);
      if (confirmation?.capability !== 'supported' || confirmation.status.state !== 'committed') throw error;
      return confirmation.status;
    });
    if (committed.checkpointCount !== prepared.checkpointCount) throw new Error('Candidate handover checkpoint count changed');
    await marker(directory, 'settled.json', intent);
    return candidate;
  } catch (error) {
    options.releaseCandidate(candidate);
    throw error;
  }
}
