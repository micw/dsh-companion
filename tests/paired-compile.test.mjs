import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { compilePairedCompanion, preparePairedCompanion, pairedInputAllowed } from '../runtime/dsh/scripts/compile-paired.mjs';
import { validateResourceLayout } from '../runtime/dsh/scripts/resource-layout.mjs';

test('paired inputs exclude stale output, incremental metadata, private files and dependency links', () => {
  for (const name of ['lib/index.js', 'tsconfig.tsbuildinfo', 'node_modules/x', '.env.local', '.git/config', 'build/x']) {
    assert.equal(pairedInputAllowed(`/fixture/${name}`, '/fixture'), false, name);
  }
  assert.equal(pairedInputAllowed('/fixture/src/index.ts', '/fixture'), true);
});

for (const layout of ['external', 'in-tree-cache']) {
test(`paired compile remaps target packages, removes shim and gates publication (${layout})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'paired-compile-test-'));
  try {
    const source = join(root, 'source');
    const target = layout === 'external' ? join(root, 'target')
      : join(source, 'build/runtime-cache/fixture/.dsh-companion-dsh-source-linux-x64');
    const bin = join(root, 'bin');
    for (const dir of [join(source, 'packages/plugin/lib'), join(target, 'packages/core/api'), join(source, 'tests'), join(source, 'vscode'), bin]) await mkdir(dir, { recursive: true });
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { 'build:ui': 'fixture-ui-build' } }));
    await writeFile(join(source, 'tsconfig.base.json'), JSON.stringify({ compilerOptions: { paths: { '@deepseek-ai/dsh-typert-protocol': ['shim.d.ts'] } } }));
    await writeFile(join(source, 'packages/plugin/package.json'), JSON.stringify({ name: '@dsh-companion/plugin', version: '0.0.0', devDependencies: { '@deepseek-ai/api': 'link:../../live' } }));
    await writeFile(join(source, 'packages/plugin/lib/stale.js'), 'stale');
    await writeFile(join(target, 'packages/core/api/package.json'), JSON.stringify({ name: '@deepseek-ai/api', types: 'lib/types/index.d.ts' }));
    await writeFile(join(source, 'tests/client-sdk.tsconfig.json'), JSON.stringify({ compilerOptions: {}, include: ['client-sdk.type-test.ts', '../typert-protocol.d.ts'] }));
    await writeFile(join(source, 'vscode/tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@dsh-companion/chat-ui': ['ui/chat/lib/index.d.ts'] } } }));
    await writeFile(join(bin, 'pnpm'), '#!/usr/bin/env node\nconst fs = require("node:fs"); fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ args: process.argv.slice(2), nodeOptions: process.env.NODE_OPTIONS }) + "\\n"); if (process.env.FAIL_BUILD && process.argv.includes("build")) process.exit(17);\n');
    await chmod(join(bin, 'pnpm'), 0o755);
    const log = join(root, 'calls');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALL_LOG: log, NODE_OPTIONS: '--trace-warnings' };
    const paired = await compilePairedCompanion(target, source, env);
    assert.equal(dirname(paired.root), dirname(target));
    assert.equal((await readdir(paired.root)).includes('build'), false, 'cache tree must be excluded before recursive copying');
    const manifest = JSON.parse(await readFile(join(paired.root, 'packages/plugin/package.json'), 'utf8'));
    assert.equal(manifest.devDependencies['@deepseek-ai/api'], `link:${target}/packages/core/api`);
    assert.equal(manifest.version, '0.0.0');
    await assert.rejects(readFile(join(paired.root, 'packages/plugin/lib/stale.js')), { code: 'ENOENT' });
    const base = JSON.parse(await readFile(join(paired.root, 'tsconfig.base.json'), 'utf8'));
    assert.equal(base.compilerOptions.paths['@deepseek-ai/dsh-typert-protocol'], undefined);
    const fixture = JSON.parse(await readFile(join(paired.root, 'tests/client-sdk.tsconfig.json'), 'utf8'));
    assert.deepEqual(fixture.compilerOptions.paths['@deepseek-ai/api'], [`${target}/packages/core/api/lib/types/index.d.ts`]);
    assert.deepEqual(fixture.compilerOptions.paths['@dsh-companion/chat-ui'], ['ui/chat/lib/index.d.ts']);
    assert.deepEqual(fixture.include, ['client-sdk.type-test.ts']);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(calls.length, 4);
    assert.equal(calls.every(call => call.nodeOptions === undefined), true);
    assert.equal(calls[1].args.at(-1), 'build:ui');
    assert.equal(calls[2].args.at(-1), 'build');
    assert.equal(calls[3].args.at(-1), 'typecheck');
    await paired.dispose();
    await assert.rejects(compilePairedCompanion(target, source, { ...env, FAIL_BUILD: '1' }), /qualification failed/);
    assert.equal((await readdir(dirname(target))).some(name => name.startsWith('.companion-paired-')), false);
    assert.equal(JSON.parse(await readFile(join(target, 'packages/core/api/package.json'), 'utf8')).name, '@deepseek-ai/api', 'cleanup must preserve the prepared target');
    const isolationParent = join(root, 'isolated');
    await mkdir(isolationParent);
    const isolated = await preparePairedCompanion(target, source, env, { parentDirectory: isolationParent });
    try {
      assert.equal(dirname(isolated.root), isolationParent, 'focused smoke can force an external whole-workspace copy');
      assert.equal(JSON.parse(await readFile(join(isolated.root, 'packages/plugin/package.json'), 'utf8')).name, '@dsh-companion/plugin');
      await readFile(join(isolated.root, 'tsconfig.base.json'));
      assert.equal((await readdir(isolated.root)).includes('build'), false);
    } finally { await isolated.dispose(); }
    assert.deepEqual(await readdir(isolationParent), []);
    const original = JSON.parse(await readFile(join(source, 'packages/plugin/package.json'), 'utf8'));
    assert.equal(original.devDependencies['@deepseek-ai/api'], 'link:../../live');
  } finally { await rm(root, { recursive: true, force: true }); }
});
}

test('rc3 Office resources require locked archives and safe relative destinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-layout-test-'));
  try {
    const archive = { name: 'fixture', version: '1.0.0', url: 'https://registry.npmjs.org/fixture.tgz', integrity: 'sha512-YQ==' };
    const manifest = { target: 'linux-x64', identity: 'a'.repeat(64), office: [{ ...archive, directory: 'node_modules/fixture' }], pnpm: archive };
    const put = () => writeFile(join(root, 'downloads.json'), JSON.stringify(manifest));
    await put();
    await validateResourceLayout(root);
    manifest.office[0].directory = 'node_modules/../escape';
    await put();
    await assert.rejects(validateResourceLayout(root), /Office resource/);
    manifest.office[0].directory = 'node_modules/fixture';
    delete manifest.pnpm.integrity;
    await put();
    await assert.rejects(validateResourceLayout(root), /locked identity/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
