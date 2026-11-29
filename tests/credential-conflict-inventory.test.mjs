import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { inventory } from '../scripts/credential-conflict-inventory.mjs';

const sourceRoot = process.env.DSH_COMPAT_TARGET_SOURCE;
const cli = resolve('scripts/credential-conflict-inventory.mjs');
async function fixture() {
  const parent = join(homedir(), '.local/share/dsh-companion');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, 'credential-inventory-synthetic-'));
  await chmod(root, 0o700);
  const paths = Object.fromEntries(['config', 'definition', 'credentials', 'project', 'user'].map(name => [name, join(root, name)]));
  const put = (key, value) => writeFile(paths[key], typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  const config = { sourceRoot: resolve(sourceRoot), credentialFile: paths.credentials, environmentDefinition: paths.definition };
  await put('config', config);
  await put('definition', { processRefs: ['SYNTHETIC_A', 'SYNTHETIC_B'], projectEnvFile: paths.project, userEnvFile: paths.user });
  await put('credentials', 'version: 1\nrefs:\n  SYNTHETIC_A: synthetic-stored-never-output\n  SYNTHETIC_B: synthetic-second-never-output\nforeign: synthetic-foreign-never-output\n');
  await put('project', 'SYNTHETIC_A=synthetic-project-never-output\nSYNTHETIC_B=\n');
  await put('user', 'SYNTHETIC_A=synthetic-user-never-output\nSYNTHETIC_B=synthetic-shadowed-never-output\n');
  return { paths, put, config };
}

test('presence inventory selects target sources and never mutates credentials', { skip: !sourceRoot }, async () => {
  const { paths, put, config } = await fixture();
  const before = await readFile(paths.credentials);
  const result = await inventory(paths.config, { SYNTHETIC_A: 'synthetic-process-never-output' });
  assert.deepEqual(result, { blocked: true, count: 1, conflicts: [{ ref: 'SYNTHETIC_A', sources: ['stored', 'process'] }] });
  assert.deepEqual(await readFile(paths.credentials), before);
  assert.equal((await inventory(paths.config, {})).conflicts[0].sources[1], 'project-env');
  await put('config', { ...config, decisions: { SYNTHETIC_A: 'accept-stored' } });
  assert.equal((await inventory(paths.config, {})).blocked, false);
  await put('config', { ...config, decisions: { SYNTHETIC_A: 'preserve-environment' } });
  assert.equal((await inventory(paths.config, {})).blocked, true);
  assert.deepEqual(await readFile(paths.credentials), before);
});

test('CLI blocks safely and redacts malformed inputs and private paths', { skip: !sourceRoot }, async () => {
  const { paths, put } = await fixture();
  function run() {
    const env = { PATH: process.env.PATH, HOME: homedir() };
    const result = spawnSync(process.execPath, [cli, '--config', paths.config], { env, encoding: 'utf8' });
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /never-output|synthetic-stored|credential-inventory-synthetic|YAML|Error/);
    return result;
  }
  assert.equal(run().status, 2);
  await put('credentials', 'version: 1\nrefs: [synthetic-secret-never-output\n');
  assert.equal(run().status, 3);
  assert.deepEqual(JSON.parse(run().stdout), { blocked: true, count: 0, conflicts: [], inputAccepted: false });
  await put('credentials', 'version: 1\nrefs:\n  OMITTED_PROCESS_REF: synthetic-secret-never-output\n');
  assert.equal(run().status, 3);
  await chmod(paths.config, 0o644);
  assert.equal(run().status, 3);
});
