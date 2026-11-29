import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { developmentRuntimeLaunchUrl, guardedSourceStartup } from '../scripts/source-runtime-safety.mjs';
import { RuntimeControl } from '../vscode/out/runtimeControl.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-source-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const required = JSON.parse(await readFile(new URL('../runtime/dsh/upstream.json', import.meta.url), 'utf8'));
  return { root, sourceCheckoutVersion: required.upstream.version, managedHome: join(root, 'product', 'dsh-home'), dataHome: join(root, 'isolated-home'), ownerRoot: join(root, 'runtime-owner') };
}

test('shared source takeover refuses absent or unqualified ownership before invoking source writes', async t => {
  const f = await fixture(t);
  let writes = 0;
  const state = t.mock.method(RuntimeControl, 'fromStateFile', async () => undefined);
  const args = { ...f, dataHome: f.managedHome, ownerRoot: join(f.root, 'product', 'runtime-owner') };
  await assert.rejects(guardedSourceStartup(args, async () => { writes++; }), /Shared-home source takeover is blocked/);
  let disposed = 0;
  state.mock.mockImplementation(async () => ({ runtimeId: 'source', dispose() { disposed++; } }));
  await assert.rejects(guardedSourceStartup(args, async () => { writes++; }), /Unqualified source runtime/);
  assert.equal(writes, 0);
  assert.equal(disposed, 1);
});

test('stale source checkout cannot start even against a new isolated home', async t => {
  const f = await fixture(t);
  await assert.rejects(guardedSourceStartup({ ...f, sourceCheckoutVersion: '0.0.0-stale' }, async () => assert.fail('source writes')), /Source checkout version is incompatible/);
});

test('isolated source startup ignores an old null fence and refuses subsequent implicit migration', async t => {
  const f = await fixture(t);
  let writes = 0;
  await writeFile(`${f.dataHome}.companion-compatibility.json`, JSON.stringify({ formatVersion: 1, identity: null }));
  const result = await guardedSourceStartup(f, async () => {
    assert.equal(JSON.parse(await readFile(`${f.dataHome}.companion-compatibility.json`, 'utf8')).identity, null);
    await writeFile(join(f.dataHome, 'synthetic'), 'source-data', { mode: 0o600 });
    writes++;
  });
  assert.equal(result.reusedManagedRuntime, false);
  await assert.rejects(guardedSourceStartup(f, async () => { writes++; }), /new empty isolated home/);
  assert.equal(writes, 1);
});

test('normal source reuse and browser launch do not invoke data-home fences', async () => {
  const source = await readFile(new URL('../scripts/source-runtime-safety.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /preflightRuntimeDataHome|companion-compatibility/);
  assert.match(source, /await requireCurrentCompanionRuntime\(current\.clientModule\)/);
  assert.match(source, /await assertDevelopmentRuntimeCompatibility\(/);
  assert.match(source, /await withManagerLock\(/);
});

test('browser bootstrap rejects mismatched authority without opening anything', async t => {
  const f = await fixture(t);
  let disposed = false;
  await writeFile(join(f.root, 'package.json'), JSON.stringify({ version: f.sourceCheckoutVersion }));
  t.mock.method(RuntimeControl, 'fromStateFile', async () => ({ runtimeId: 'source', origin: 'http://127.0.0.1:3081',
    clientModule: join(f.root, 'packages', 'api', 'client-runtime', 'lib', 'index.js'),
    bootstrapUrl: async () => 'http://127.0.0.1:9999/?token=synthetic', dispose() { disposed = true; } }));
  await assert.rejects(developmentRuntimeLaunchUrl(f), /invalid launch authority/);
  assert.equal(disposed, true);
  await writeFile(join(f.root, 'package.json'), JSON.stringify({ version: '0.0.0-stale' }));
  await assert.rejects(developmentRuntimeLaunchUrl(f), /Isolated source SDK version is incompatible/);
});

test('isolated source startup refuses existing ownership before source operations', async t => {
  const f = await fixture(t);
  await mkdir(f.ownerRoot, { mode: 0o700 });
  await writeFile(join(f.ownerRoot, 'runtime.json'), '{}', { mode: 0o600 });
  await assert.rejects(guardedSourceStartup(f, async () => assert.fail('source write')), /existing or unresolved isolated ownership/);
});
