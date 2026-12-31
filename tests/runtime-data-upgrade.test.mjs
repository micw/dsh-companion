import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOfflineSnapshot, restoreOfflineSnapshot, runOfflineUpgrade, validateOfflineSnapshot } from '../scripts/runtime-data-upgrade.mjs';

const identity = 'a'.repeat(64);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-offline-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await mkdir(home, { mode: 0o700 });
  await mkdir(join(home, 'attachments'), { mode: 0o700 });
  await writeFile(join(home, 'attachments', 'synthetic'), 'synthetic-data', { mode: 0o600 });
  return { root, home, snapshot: join(root, 'snapshot') };
}

test('offline snapshots preserve complete inventory and modes; restore retains mutated home', async t => {
  const f = await fixture(t);
  await createOfflineSnapshot(f.home, f.snapshot, identity);
  const inventory = await validateOfflineSnapshot(f.snapshot, identity);
  assert.equal(inventory.entries.length, 3);
  await writeFile(join(f.home, 'attachments', 'synthetic'), 'candidate-write');
  await restoreOfflineSnapshot(f.home, f.snapshot, identity);
  assert.equal(await readFile(join(f.home, 'attachments', 'synthetic'), 'utf8'), 'synthetic-data');
  const retained = (await readdir(f.root)).find(name => name.startsWith('home.before-restore-'));
  assert.equal(await readFile(join(f.root, retained, 'attachments', 'synthetic'), 'utf8'), 'candidate-write');
  await assert.rejects(createOfflineSnapshot(f.home, f.snapshot, identity), { code: 'EEXIST' });
});

test('restore refuses wrong runtime and tampered closure before touching home', async t => {
  const f = await fixture(t);
  await createOfflineSnapshot(f.home, f.snapshot, identity);
  await assert.rejects(restoreOfflineSnapshot(f.home, f.snapshot, 'b'.repeat(64)));
  await writeFile(join(f.snapshot, 'home', 'attachments', 'synthetic'), 'tampered');
  await assert.rejects(restoreOfflineSnapshot(f.home, f.snapshot, identity));
  assert.equal(await readFile(join(f.home, 'attachments', 'synthetic'), 'utf8'), 'synthetic-data');
});

test('snapshots refuse symlinks, public home root, and nested destinations', async t => {
  const f = await fixture(t);
  await symlink('/etc', join(f.home, 'escape'));
  await assert.rejects(createOfflineSnapshot(f.home, f.snapshot, identity));
  await rm(join(f.home, 'escape'));
  await chmod(f.home, 0o755);
  await assert.rejects(createOfflineSnapshot(f.home, f.snapshot, identity));
  await chmod(f.home, 0o700);
  await assert.rejects(createOfflineSnapshot(f.home, join(f.home, 'snapshot'), identity));
  await symlink(f.home, join(f.root, 'alias'));
  await assert.rejects(createOfflineSnapshot(join(f.root, 'alias'), f.snapshot, identity));
});

test('public inner modes are private in snapshots, unchanged in source, and restored exactly', async t => {
  const f = await fixture(t);
  const file = join(f.home, 'attachments', 'synthetic');
  await chmod(join(f.home, 'attachments'), 0o755);
  await chmod(file, 0o644);
  await writeFile(join(f.home, 'executable'), 'synthetic-script');
  // The process umask must not silently narrow this fixture's original mode.
  await chmod(join(f.home, 'executable'), 0o755);
  const mode = async path => (await stat(path)).mode & 0o777;
  await createOfflineSnapshot(f.home, f.snapshot, identity);
  assert.equal(await mode(join(f.home, 'attachments')), 0o755);
  assert.equal(await mode(file), 0o644);
  assert.equal(await mode(join(f.snapshot, 'home', 'attachments')), 0o700);
  assert.equal(await mode(join(f.snapshot, 'home', 'attachments', 'synthetic')), 0o600);
  assert.equal(await mode(join(f.snapshot, 'home', 'executable')), 0o700);
  await writeFile(file, 'candidate-data');
  await chmod(file, 0o600);
  await restoreOfflineSnapshot(f.home, f.snapshot, identity);
  assert.equal(await mode(join(f.home, 'attachments')), 0o755);
  assert.equal(await mode(file), 0o644);
  assert.equal(await mode(join(f.home, 'executable')), 0o755);
  assert.equal(await mode(f.home), 0o700);
  assert.equal(await readFile(file, 'utf8'), 'synthetic-data');
});

test('CLI contract refuses implicit external-writer coordination', async () => {
  await assert.rejects(runOfflineUpgrade({ operation: 'prepare-upgrade' }), /stopped external-writer contract/);
});
