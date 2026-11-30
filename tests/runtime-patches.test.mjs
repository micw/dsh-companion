import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { cp, link, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import {
  DSH_RUNTIME_ROOT,
  loadUpstreamManifest,
  patchSetSha256,
  verifyPatchFiles,
} from '../runtime/dsh/scripts/manifest.mjs';

async function patchText(manifest, id) {
  const patch = manifest.patches.find((candidate) => candidate.id === id);
  assert.ok(patch, `missing patch ${id}`);
  return { patch, text: await readFile(new URL(`../runtime/dsh/${patch.file}`, import.meta.url), 'utf8') };
}

test('the exact DSH runtime pin and ordered patch series are integrity checked', async () => {
  const manifest = await loadUpstreamManifest();
  await verifyPatchFiles(manifest);
  assert.deepEqual(manifest.upstream, {
    repository: 'https://github.com/deepseek-ai/deepseek-harness.git',
    version: '0.2.2-rc.3',
    tag: 'dsh-v0.2.2-rc.3',
    commit: '38a6a5c965aa99ab525161efb7cc5cf1fe62fced',
    tree: '77ab54bbce37988207baa603b1d39aa9db9aeaaa',
  });
  assert.match(patchSetSha256(manifest), /^[0-9a-f]{64}$/);
  assert.deepEqual(manifest.patches.map((patch) => patch.id), [
    'node-client-object-runtime',
    'companion-model-runtime-semantics',
    'explicit-manual-compaction-route',
    'agent-preset-fallbacks',
    'agent-session-title-proposal',
    'label-configured-user-global-instructions',
    'reproducible-sea-bootstrap',
    'reuse-unchanged-live-search-observations',
    'search-api-lookahead',
    'explicit-title-refresh-route',
    'bash-sandbox-context',
    'model-option-catalog-transport',
    'skip-identical-node-pty-prebuild-files',
  ]);
});

test('staging the native PTY skips only files already installed as the same hard link', async () => {
  const { text } = await patchText(await loadUpstreamManifest(), 'skip-identical-node-pty-prebuild-files');
  const additions = text.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n');
  const source = additions.match(/filter: (\(from, to\) => \{[\s\S]*?\}),/u)?.[1];
  assert.ok(source);
  const filter = runInNewContext(source, { statSync });
  await using root = await mkdtempDisposable(join(tmpdir(), 'dsh-pty-prebuild-'));
  const from = join(root.path, 'source');
  const to = join(root.path, 'staged');
  await mkdir(from);
  await mkdir(to);
  await writeFile(join(from, 'pty.node'), 'native addon');
  await link(join(from, 'pty.node'), join(to, 'pty.node'));
  await writeFile(join(from, 'helper'), 'new helper');
  await writeFile(join(to, 'helper'), 'old helper');
  await assert.rejects(cp(from, to, { recursive: true }), { code: 'ERR_FS_CP_EINVAL' });
  await writeFile(join(from, 'missing'), 'new file');
  await cp(from, to, { recursive: true, filter });
  assert.equal(statSync(join(to, 'pty.node')).ino, statSync(join(from, 'pty.node')).ino);
  assert.equal(await readFile(join(to, 'helper'), 'utf8'), 'new helper');
  assert.equal(await readFile(join(to, 'missing'), 'utf8'), 'new file');
});

test('the model option patch stays in catalog and LLM metadata owners', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'model-option-catalog-transport');
  assert.deepEqual(patch.affectedModules, ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-api-session-controller']);
  const changedPaths = [...text.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gmu)].map((match) => match[2]);
  assert.deepEqual(changedPaths, [
    'packages/api/session-controller/src/catalog.ts',
    'packages/api/session-controller/src/types.ts',
    'packages/api/session-controller/tests/session-models.host.spec.ts',
    'packages/llm/llm/src/index.ts',
    'packages/llm/llm/src/types.ts',
  ]);
});

test('Bash sandbox context uses executor facts in the owning renderers without changing policy or persistence', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'bash-sandbox-context');
  assert.deepEqual(patch.affectedModules, ['@deepseek-ai/dsh-tool-bash']);
  assert.match(text, /sandboxContextMarker\(result\.sandbox\)/u);
  assert.match(text, /sandboxContextMarker\(sandbox\)/u);
  assert.match(text, /\[sandbox: mode=\$\{sandbox\.mode\}\]/u);
  assert.match(text, /\[sandbox: context not reported\]/u);
  assert.match(text, /REAL Loader composition logs exactly the sandbox context seen by the model/u);
  assert.match(text, /EACCES: optional configuration unavailable/u);
  const changedPaths = [...text.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gmu)].map((match) => match[2]);
  assert.ok(changedPaths.length > 0);
  assert.ok(changedPaths.every((path) => path.startsWith('packages/shell/tool-bash/')));
  assert.ok(!changedPaths.some((path) => path.endsWith('src/index.ts')));
});

test('the Node Client patch stays outside DSH Agent and Session ownership', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'node-client-object-runtime');
  assert.match(text, /packages\/api\/client-runtime\/src\/index\.ts/u);
  assert.doesNotMatch(text, /diff --git a\/packages\/api\/gateway\//u);
  assert.match(text, /interactions: 'answer'/u);
  assert.match(text, /createWebSocket/u);
  assert.match(text, /streamBaseUrl/u);
  assert.doesNotMatch(text, /packages\/core\/(?:agent|agent-loop|session)\/src/u);
  assert.deepEqual(patch.affectedModules, [
    '@deepseek-ai/dsh-api-client-runtime',
    '@deepseek-ai/dsh-api-gateway/client',
  ]);
  assert.equal(DSH_RUNTIME_ROOT.endsWith('/runtime/dsh'), true);
});

test('the model runtime patch carries persistence, migration, accounting, and provider contracts together', async () => {
  const manifest = await loadUpstreamManifest();
  const { text } = await patchText(manifest, 'companion-model-runtime-semantics');
  assert.match(text, /interface ModelCallAccounting/u);
  assert.match(text, /statuses\?: readonly TimedModelStatus\[\]/u);
  assert.match(text, /legacy accounting requires a usage or finish chunk/u);
  assert.match(text, /2026-10-10-companion-assistant-accounting-status\.md/u);
  assert.match(text, /interface LlmProviderFamily/u);
  assert.match(text, /mapAccounting\?:/u);
  assert.match(text, /turnId\?: LlmTurnId/u);
  assert.match(text, /session-format-v3-to-v4/u);
  assert.doesNotMatch(text, /ProviderInstancesSection/u);
});

test('the manual compaction patch routes one summary call without mutating selection', async () => {
  const manifest = await loadUpstreamManifest();
  const { text } = await patchText(manifest, 'explicit-manual-compaction-route');
  assert.match(text, /interface ManualCompactionTarget/u);
  assert.match(text, /--provider <id> --model <id>/u);
  assert.match(text, /target\?: ManualCompactionTarget/u);
  assert.match(text, /docs\/subsystems\/compaction\.md/u);
});

test('the preset fallback patch keeps retired ids out of the roster', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'agent-preset-fallbacks');
  assert.match(text, /fallbacks: z\.dict\(z\.string\(\)\)\.default\(\{\}\)/u);
  assert.match(text, /definitionFor\(id: string\)/u);
  assert.match(text, /some\(row => row\.id === 'retired'\)\)\.toBe\(false\)/u);
  assert.deepEqual(patch.affectedModules, ['@deepseek-ai/dsh-agent-preset-registry']);
});

test('the title patch accepts model proposals without changing the persisted source vocabulary', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'agent-session-title-proposal');
  assert.match(text, /proposeFromAgent\(/u);
  assert.match(text, /agent title superseded automatic title generation/u);
  assert.match(text, /provider: providerId/u);
  assert.match(text, /JSONL|persist|round.trip/iu);
  assert.doesNotMatch(text, /kind: 'agent'/u);
  assert.deepEqual(patch.affectedModules, ['@deepseek-ai/dsh-session-title', '@deepseek-ai/dsh-tool-cordis']);
});

test('the global instructions patch labels the configured source and scope', async () => {
  const manifest = await loadUpstreamManifest();
  const { patch, text } = await patchText(manifest, 'label-configured-user-global-instructions');
  assert.match(text, /fromHome = relative\(homedir\(\), home\)/u);
  assert.match(text, /instructionHomeDisplay\(config\.dshHome\)/u);
  assert.match(text, /agentsHomeDisplay\(config\.agentsHome\)/u);
  assert.match(text, /~\/\.custom-harness\/AGENTS\.md/u);
  assert.deepEqual(patch.affectedModules, ['@deepseek-ai/dsh-agent-instructions']);
});

test('upstream SEA compression replaces the retired downstream patch', async () => {
  const manifest = await loadUpstreamManifest();
  assert.equal(manifest.patches.some(patch => patch.id === 'compress-enhanced-sea-assets'), false);
  const assessment = await readFile(new URL('../runtime/dsh/patches/compress-enhanced-sea-assets.md', import.meta.url), 'utf8');
  assert.match(assessment, /Brotli/u);
});

test('SEA bootstrap uses a canonical embedded filename and permits exact target Node versions', async () => {
  const manifest = await loadUpstreamManifest();
  const { text } = await patchText(manifest, 'reproducible-sea-bootstrap');
  assert.match(text, /\+\s+main: 'sea-main\.js'/);
  assert.match(text, /node24\.21\.0-linux-x64/);
  assert.match(text, /filename: relative\(REPOSITORY_ROOT, fileId\)/);
  assert.match(text, /await rm\(join\(this\.staging, 'node_modules', '\.modules\.yaml'\), \{ force: true \}\)/);
  const builder = await readFile(new URL('../runtime/dsh/scripts/build-linux.mjs', import.meta.url), 'utf8');
  assert.match(builder, /absWorkingDir: prepared/);
  assert.match(builder, /const NODE_TARGET = 'node24\.21\.0-linux-x64'/);
});

test('compressed SEA assets admit empty files without dropping the decoded-size check', async () => {
  const manifest = await loadUpstreamManifest();
  assert.equal(manifest.patches.some(patch => patch.id === 'fix-empty-sea-assets'), false);
  const assessment = await readFile(new URL('../runtime/dsh/patches/fix-empty-sea-assets.md', import.meta.url), 'utf8');
  assert.match(assessment, /upstream/iu);
  const compressed = zstdCompressSync(Buffer.alloc(0));
  assert.throws(() => zstdDecompressSync(compressed, { maxOutputLength: 0 }), {
    code: 'ERR_OUT_OF_RANGE',
  });
  assert.equal(zstdDecompressSync(compressed, { maxOutputLength: 1 }).length, 0);
});
