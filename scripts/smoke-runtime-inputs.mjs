/** Cold/warm bundle regression without changing tracked sources or the caller's build outputs. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePairedCompanion } from '../runtime/dsh/scripts/compile-paired.mjs';
import { runtimeSourceTreeFingerprint, runtimeTreeFingerprint } from '../runtime/dsh/scripts/fingerprint.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const original = join(root, 'packages', 'provider-catalog');
const dshSource = resolve(process.env.DSH_COMPANION_DSH_SOURCE ?? join(root, '..', 'deepseek-harness'));
const env = { ...process.env };
delete env.NODE_OPTIONS;
const beforePublication = await runtimeTreeFingerprint(original);
const beforeSource = await runtimeSourceTreeFingerprint(original);
let paired;
try {
  // Keep the original package identity and aggregate compiler paths inside one complete,
  // external source copy. A same-name sibling fixture can redirect emit into the caller.
  // The workspace parent stays outside Companion, on its filesystem for pnpm store reuse.
  paired = await preparePairedCompanion(dshSource, root, env, { parentDirectory: dirname(root) });
  const fixture = join(paired.root, 'packages', 'provider-catalog');
  const manifest = JSON.parse(await readFile(join(fixture, 'package.json'), 'utf8'));
  assert.equal(manifest.scripts.build, 'tsc -b tsconfig.json --force && tsdown');
  const build = () => execFileSync('pnpm', ['run', 'build'], { cwd: fixture, env, stdio: 'inherit' });
  build();
  const first = await runtimeTreeFingerprint(join(fixture, 'lib'));
  build();
  const second = await runtimeTreeFingerprint(join(fixture, 'lib'));
  assert.equal(second, first, 'Cold and warm provider-catalog output bytes must match before Runtime cache lookup');
  console.log(`Cold/warm provider-catalog bundle identity passed: ${first}`);
} finally {
  try {
    await paired?.dispose();
  } finally {
    assert.equal(await runtimeSourceTreeFingerprint(original), beforeSource, 'Runtime input smoke changed caller package sources');
    assert.equal(await runtimeTreeFingerprint(original), beforePublication, 'Runtime input smoke changed caller package publication/build outputs');
  }
}
