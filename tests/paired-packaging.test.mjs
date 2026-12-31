import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createVsix, bundleVsixExtension } from '../scripts/create-vsix.mjs';
import { build } from '../vscode/node_modules/esbuild/lib/main.js';
import { createRequire } from 'node:module';

test('VSIX consumes only explicit paired sources/media while publishing outside the copy', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'paired-vsix-'));
  try {
    const source = join(temporary, 'paired');
    const artifacts = join(temporary, 'artifacts');
    const payload = join(temporary, 'payload');
    for (const dir of ['vscode/src', 'vscode/media', 'vscode/node_modules/esbuild/lib', 'vscode/node_modules/.bin']) {
      await mkdir(join(source, dir), { recursive: true });
    }
    await mkdir(payload);
    await writeFile(join(source, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0' }));
    await writeFile(join(source, 'vscode/package.json'), JSON.stringify({ version: '0.0.0', name: 'paired-fixture' }));
    await writeFile(join(source, 'vscode/src/extension.ts'), 'paired-extension');
    await writeFile(join(source, 'vscode/media/chat.js'), 'paired-media');
    await writeFile(join(source, 'vscode/README.md'), 'paired-readme');
    await writeFile(join(source, 'features.md'), 'paired-features');
    await writeFile(join(source, 'LICENSE'), 'paired-license');
    await writeFile(join(source, 'vscode/node_modules/esbuild/lib/main.js'), `import {readFile} from 'node:fs/promises'; export async function build(options) {return {outputFiles: [{path: options.outfile, contents: await readFile(options.entryPoints[0])}, {path: options.outfile + '.map', text: JSON.stringify({version:3,sources:options.entryPoints,sourcesContent:['paired-extension'],names:[],mappings:''})}]};}`);
    await writeFile(join(source, 'vscode/node_modules/.bin/vsce'), '#!/usr/bin/env node\nconst fs = require("node:fs"); fs.writeFileSync(process.argv[process.argv.indexOf("--out") + 1], "fixture-vsix");\n');
    await chmod(join(source, 'vscode/node_modules/.bin/vsce'), 0o755);
    const runtimeId = 'a'.repeat(64);
    await writeFile(join(payload, 'runtime-manifest.json'), JSON.stringify({ formatVersion: 2, runtimeId, target: 'linux-x64' }));
    const output = await createVsix({ version: '1.2.3', runtimePayload: payload, runtimeId, sourceRoot: source, artifactRoot: artifacts });
    assert.equal(output, join(artifacts, 'dist/dsh-companion-1.2.3.vsix'));
    const stage = join(artifacts, 'build/vscode-package');
    assert.equal(await readFile(join(stage, 'out/extension.js'), 'utf8'), 'paired-extension');
    assert.equal(await readFile(join(stage, 'media/chat.js'), 'utf8'), 'paired-media');
    assert.equal(await readFile(join(stage, 'features.md'), 'utf8'), 'paired-features');
    assert.equal(JSON.parse(await readFile(join(stage, 'package.json'), 'utf8')).version, '1.2.3');
    assert.equal(JSON.parse(await readFile(join(source, 'vscode/package.json'), 'utf8')).version, '0.0.0');
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('real bundles keep canonical source names and module identities across private paired roots', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'paired-bundle-privacy-'));
  try {
    const bundles = [];
    for (const suffix of ['alpha', 'beta']) {
      const sourceRoot = join(temporary, '.local/share', `.companion-paired-${suffix}`);
      const target = join(temporary, '.local/share', `upgrade-prepared-${suffix}`);
      const outfile = join(temporary, `artifacts-${suffix}/out/extension.js`);
      for (const path of [join(sourceRoot, 'vscode/src'), join(sourceRoot, 'node_modules/@deepseek-ai'), join(target, 'packages/api/fixture/lib'), join(temporary, `artifacts-${suffix}/out`)]) {
        await mkdir(path, { recursive: true });
      }
      await writeFile(join(sourceRoot, 'package.json'), '{"type":"commonjs"}');
      for (const module of ['left', 'right']) await writeFile(join(sourceRoot, `vscode/src/${module}.cjs`), 'exports.Widget = class Widget {};');
      const publishedMap = { version: 3, sources: ['https://raw.githubusercontent.com/fb55/entities/61afd4701eaa736978b13c7351cd3de9a96b04bc/src/decode.ts'], sourcesContent: ['exports.value = 23;'], names: [], mappings: 'AAAA' };
      await writeFile(join(sourceRoot, 'vscode/src/published.cjs'), `exports.value = 23;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(publishedMap)).toString('base64')}\n`);
      await writeFile(join(sourceRoot, 'vscode/src/extension.ts'), 'const left = require("./left.cjs"); const right = require("./right.cjs"); const target = require("@deepseek-ai/fixture"); const published = require("./published.cjs"); module.exports = {leftName: new left.Widget().constructor.name, rightName: new right.Widget().constructor.name, distinct: left.Widget !== right.Widget, target: target.value, published: published.value};');
      await writeFile(join(target, 'packages/api/fixture/package.json'), '{"name":"@deepseek-ai/fixture","main":"lib/index.cjs"}');
      await writeFile(join(target, 'packages/api/fixture/lib/index.cjs'), 'module.exports = require("./value.cjs");');
      await writeFile(join(target, 'packages/api/fixture/lib/value.cjs'), 'exports.value = 17;');
      await symlink(join(target, 'packages/api/fixture'), join(sourceRoot, 'node_modules/@deepseek-ai/fixture'), 'dir');
      await bundleVsixExtension({ build, sourceRoot, outfile, dshSourceRoot: target });
      const code = await readFile(outfile, 'utf8');
      const mapText = await readFile(`${outfile}.map`, 'utf8');
      const map = JSON.parse(mapText);
      assert.equal(/\.companion-paired-|\.local\/share|upgrade-prepared-|paired-bundle-privacy-/u.test(code + mapText), false);
      assert.ok(map.sources.includes('vscode/src/left.cjs'));
      assert.ok(map.sources.includes('vscode/src/right.cjs'));
      assert.ok(map.sources.includes('dsh/packages/api/fixture/lib/value.cjs'));
      assert.ok(map.sources.includes('npm/entities@4.5.0/src/decode.ts'), 'published immutable sourcemap identity must not be mistaken for a filesystem path');
      assert.ok(map.sources.every(path => !path.startsWith('/') && !path.startsWith('../')));
      assert.deepEqual(createRequire(import.meta.url)(outfile), { leftName: 'Widget', rightName: 'Widget', distinct: true, target: 17, published: 23 });
      bundles.push({ code, sources: map.sources, mappings: map.mappings });
      await assert.rejects(bundleVsixExtension({ build, sourceRoot, outfile: join(temporary, `artifacts-${suffix}/out/unqualified.js`) }), /unqualified external source/);
    }
    assert.deepEqual(bundles[0], bundles[1], 'temporary source and output roots must not affect emitted code or source identities');
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('sourcemap qualification refuses unknown URLs and malformed published identities even for in-tree output', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'paired-map-guard-'));
  try {
    const outfile = join(temporary, 'extension.js');
    const approvedRoot = 'https://raw.githubusercontent.com/fb55/entities/61afd4701eaa736978b13c7351cd3de9a96b04bc/src/';
    const publishedPaths = ['generated/decode-data-html.ts', 'generated/decode-data-xml.ts', 'decode_codepoint.ts', 'decode.ts', 'generated/encode-html.ts', 'escape.ts', 'index.ts'];
    const knownOutput = join(temporary, 'known.js');
    await bundleVsixExtension({ sourceRoot: temporary, outfile: knownOutput, build: async () => ({ outputFiles: [
      { path: knownOutput, contents: Buffer.from('module.exports = 1;') },
      { path: `${knownOutput}.map`, text: JSON.stringify({ version: 3, sources: publishedPaths.map(path => `${approvedRoot}${path}`), sourcesContent: publishedPaths.map(() => 'fixture'), names: [], mappings: 'AAAA' }) },
    ] }) });
    assert.deepEqual(JSON.parse(await readFile(`${knownOutput}.map`, 'utf8')).sources, publishedPaths.map(path => `npm/entities@4.5.0/src/${path}`));
    for (const source of [
      'https://example.invalid/src/index.ts',
      'https://raw.githubusercontent.com/fb55/entities/main/src/index.ts',
      `https://raw.githubusercontent.com/fb55/entities/${'0'.repeat(40)}/src/index.ts`,
      `${approvedRoot}decode.ts?token=fixture-only`,
      `${approvedRoot}decode.ts#fragment`,
      `${approvedRoot}../private.ts`,
      `${approvedRoot}%2e%2e/private.ts`,
      'data:text/plain,not-a-qualified-source',
    ]) {
      const fakeBuild = async () => ({ outputFiles: [
        { path: outfile, contents: Buffer.from('module.exports = 1;') },
        { path: `${outfile}.map`, text: JSON.stringify({ version: 3, sources: [source], sourcesContent: ['fixture'], names: [], mappings: 'AAAA' }) },
      ] });
      await assert.rejects(bundleVsixExtension({ build: fakeBuild, sourceRoot: temporary, outfile }), /(?:unqualified external|Invalid published dependency) source(?:map source)?/);
      await assert.rejects(readFile(outfile), { code: 'ENOENT' });
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('bundle privacy gate rejects hardcoded private paths in JavaScript or source contents before writing', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'paired-content-guard-'));
  try {
    const sourceRoot = join(temporary, 'source');
    const dshSourceRoot = join(temporary, 'target');
    let index = 0;
    for (const marker of [sourceRoot, dshSourceRoot, '.companion-paired-fixture', '.building-fixture']) {
      for (const location of ['code', 'sourcesContent']) {
        const outfile = join(temporary, `rejected-${index++}.js`);
        const code = location === 'code' ? `module.exports = ${JSON.stringify(marker)};` : 'module.exports = 1;';
        const content = location === 'sourcesContent' ? `export const fixture = ${JSON.stringify(marker)};` : 'fixture';
        const fakeBuild = async () => ({ outputFiles: [
          { path: outfile, contents: Buffer.from(code) },
          { path: `${outfile}.map`, text: JSON.stringify({ version: 3, sources: [join(sourceRoot, 'vscode/src/extension.ts')], sourcesContent: [content], names: [], mappings: 'AAAA' }) },
        ] });
        await assert.rejects(bundleVsixExtension({ build: fakeBuild, sourceRoot, dshSourceRoot, outfile }), error => {
          assert.equal(error.message, 'Extension bundle contains private build paths');
          return true;
        });
        await assert.rejects(readFile(outfile), { code: 'ENOENT' });
        await assert.rejects(readFile(`${outfile}.map`), { code: 'ENOENT' });
      }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('packaging performs source identity checks before isolated paired qualification', async () => {
  const script = await readFile(new URL('../scripts/package-vscode.mjs', import.meta.url), 'utf8');
  assert.ok(script.indexOf('runtimeFingerprint(resolve(root, dshSource))') < script.indexOf('preparePairedCompanion(prepared, root, env)'));
  assert.ok(script.includes("['run', 'test'], { cwd: paired.root, env }"));
  assert.ok(script.includes("['run', 'test:remote'], { cwd: paired.root, env }"));
  assert.ok(script.includes("join(prepared, 'node_modules/typescript/bin/tsc')"));
  assert.ok(script.includes("join(paired.root, 'tests/client-sdk.tsconfig.json')"));
  assert.ok(script.includes('sourceRoot: paired.root, artifactRoot: root'));
  const managedSmoke = script.indexOf("'smoke-managed-runtime.mjs'");
  const publication = script.indexOf('await createVsix(');
  assert.ok(managedSmoke >= 0 && publication > managedSmoke);
  for (const name of ['smoke-image-tools-runtime.mjs', 'smoke-fork-inbox-isolation.mjs', 'smoke-background-activity.mjs', 'smoke-runtime-restart.mjs', 'smoke-remote-runtime.mjs']) {
    const position = script.indexOf(`'${name}'`);
    assert.ok(position > managedSmoke && position < publication, `${name} must qualify the owned isolated fixtures before VSIX publication`);
  }
  assert.ok(script.includes('for (const [script, options] of ['), 'stock qualification must run sequentially');
  assert.ok(script.includes("['smoke-remote-runtime.mjs', ['--managed-remote']]"));
  assert.ok(script.includes("run(process.execPath, [join(paired.root, 'scripts', script), '--payload', runtimePayload, ...options]"));
  assert.equal(script.includes("run('pnpm', ['run', 'build']);"), false);
});
