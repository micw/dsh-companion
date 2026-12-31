import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PRODUCT_PROVIDERS, productProviderRoots } from '../scripts/product-packages.mjs';
import { stageCompanionPackages, normalizeWorkspaceDependencies } from '../runtime/dsh/scripts/stage-companion.mjs';
import { packageManifests } from '../runtime/dsh/scripts/compile-paired.mjs';
import { runtimeTreeFingerprint } from '../runtime/dsh/scripts/fingerprint.mjs';
import { loadUpstreamManifest } from '../runtime/dsh/scripts/manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('all product DSH peers match the exact managed runtime pin', async () => {
  const upstream = await loadUpstreamManifest();
  const packages = join(root, 'packages');
  const roots = (await readdir(packages, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name !== 'providers')
    .map(entry => join(packages, entry.name));
  for (const directory of [...roots, ...productProviderRoots(root)]) {
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    assert.equal(manifest.version, '0.0.0');
    for (const [name, version] of Object.entries(manifest.peerDependencies ?? {})) {
      if (name.startsWith('@deepseek-ai/dsh')) {
        assert.equal(version, upstream.upstream.version, `${manifest.name}: ${name}`);
      }
    }
  }
  const openrouter = JSON.parse(await readFile(join(packages, 'providers', 'openrouter', 'package.json'), 'utf8'));
  assert.equal(openrouter.dependencies['@earendil-works/pi-ai'], '1.9.0');
});

test('provider packages are optional workspace plugins at the same product revision', async () => {
  const workspace = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(workspace, /packages\/providers\/\*/);
  const roots = productProviderRoots(root);
  assert.equal(roots.length, 3);
  assert.equal(PRODUCT_PROVIDERS.some(provider => provider.name === '@dsh-companion/provider-openrouter'), false);
  for (const [index, providerRoot] of roots.entries()) {
    const manifest = JSON.parse(await readFile(join(providerRoot, 'package.json'), 'utf8'));
    assert.equal(manifest.name, PRODUCT_PROVIDERS[index].name);
    assert.equal(manifest.version, '0.0.0');
    assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      if (name.startsWith('@dsh-companion/')) assert.equal(version, 'workspace:*');
    }
    await assert.rejects(access(join(providerRoot, 'pnpm-lock.yaml')), { code: 'ENOENT' });
    await assert.rejects(access(join(providerRoot, 'pnpm-workspace.yaml')), { code: 'ENOENT' });
  }
  const bundle = JSON.parse(await readFile(join(root, 'packages', 'bundle', 'package.json'), 'utf8'));
  for (const provider of PRODUCT_PROVIDERS) assert.equal(bundle.dependencies[provider.name], undefined);
});

test('runtime staging flattens all optional providers and preserves profile load order without sibling inputs', async () => {
  const prepared = await mkdtemp(join(tmpdir(), 'companion-monorepo-stage-'));
  try {
    await mkdir(join(prepared, 'apps', 'cli'), { recursive: true });
    await writeFile(join(prepared, 'apps', 'cli', 'package.json'), JSON.stringify({ dependencies: {} }));
    // Model the prepared workspace explicitly; staging must not invent unknown workspace packages.
    const targets = new Map();
    for (const [, manifest] of (await packageManifests(root)).values()) {
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(manifest[section] ?? {})) {
          if (!name.startsWith('@deepseek-ai/')) continue;
          const record = targets.get(name) ?? { version: '0.0.0', vendor: false };
          if (/^\d+\.\d+\.\d+/u.test(version)) record.version = version;
          if (version.includes('/vendor/')) record.vendor = true;
          targets.set(name, record);
        }
      }
    }
    for (const [index, [name, target]] of [...targets].entries()) {
      const directory = target.vendor ? join(prepared, 'vendor', String(index)) : join(prepared, 'packages', 'fixture', String(index));
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: target.version }));
    }
    const profile = await stageCompanionPackages(prepared, root);
    assert.deepEqual(profile, ['@dsh-companion/bundle', ...PRODUCT_PROVIDERS.map(provider => provider.name)]);
    const destination = join(prepared, 'packages', 'dsh-companion');
    const entries = await readdir(destination);
    assert.equal(entries.includes('providers'), false);
    assert.equal(entries.includes('chat-ui'), false, 'browser-only UI must not enter the managed backend payload');
    assert.equal(entries.includes('web-search'), true);
    assert.equal(entries.includes('web-search-brave'), true);
    const handoverDir = join(destination, 'runtime-handover');
    const handover = JSON.parse(await readFile(join(handoverDir, 'package.json'), 'utf8'));
    const bundleDir = join(destination, 'bundle');
    const bundle = JSON.parse(await readFile(join(bundleDir, 'package.json'), 'utf8'));
    assert.equal(handover.name, '@dsh-companion/runtime-handover');
    assert.equal(handover.peerDependencies['@deepseek-ai/dsh-api-remote-access'], 'workspace:*');
    assert.equal(handover.peerDependencies['@deepseek-ai/cordis'], 'workspace:~');
    assert.equal(handover.devDependencies, undefined);
    await access(join(handoverDir, handover.main));
    await access(join(handoverDir, handover.exports['./typert'].default));
    assert.equal(bundle.dependencies[handover.name], 'workspace:*');
    assert.match(await readFile(join(bundleDir, 'cordis.patch.yml'), 'utf8'),
      /id: dsh-companion-runtime-handover\n\s+name: '@dsh-companion\/runtime-handover'/u);
    for (const provider of PRODUCT_PROVIDERS) {
      const dir = join(destination, provider.name.split('/')[1]);
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      assert.equal(manifest.name, provider.name);
      assert.equal(manifest.version, '0.0.0');
      assert.equal(manifest.devDependencies, undefined);
      assert.equal(manifest.scripts, undefined);
      assert.equal(manifest.dependencies['@dsh-companion/model-policy'], 'workspace:*');
      assert.equal(manifest.dependencies['@deepseek-ai/schemastery'], 'workspace:~');
      assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], 'workspace:~');
      for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [name, range] of Object.entries(manifest[section] ?? {})) {
          if (targets.has(name)) assert.ok(range.startsWith('workspace:'), `${name} must not resolve a registry instance`);
        }
      }
      await access(join(dir, manifest.main));
      await access(join(dir, 'cordis.patch.yml'));
      await assert.rejects(access(join(dir, 'src')), { code: 'ENOENT' });
      await assert.rejects(access(join(dir, 'tests')), { code: 'ENOENT' });
      await assert.rejects(access(join(dir, 'node_modules')), { code: 'ENOENT' });
    }
    const internalRouter = JSON.parse(await readFile(join(destination, 'provider-openrouter', 'package.json'), 'utf8'));
    assert.equal(internalRouter.name, '@dsh-companion/provider-openrouter');
    assert.equal(internalRouter.devDependencies, undefined);
    const cli = JSON.parse(await readFile(join(prepared, 'apps', 'cli', 'package.json'), 'utf8'));
    for (const name of profile) assert.equal(cli.dependencies[name], 'workspace:*');
    assert.equal(cli.dependencies['@dsh-companion/provider-openrouter'], undefined, 'OpenRouter engine is a dependency, not a second loaded bundle');
  } finally {
    await rm(prepared, { recursive: true, force: true });
  }
});

test('runtime workspace normalization binds vendor peers and rejects drift or invented local packages', () => {
  const targets = new Map([
    ['@deepseek-ai/cordis', { version: '4.1.0', vendor: true }],
    ['@deepseek-ai/cordis-plugin-loader', { version: '1.1.0', vendor: true }],
    ['@deepseek-ai/dsh-session', { version: '0.2.2-rc.3', vendor: false }],
  ]);
  const manifest = {
    dependencies: { '@deepseek-ai/cordis': 'link:/target/vendor/cordis', 'external-package': '^3.0.0' },
    peerDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/cordis-plugin-loader': '1.1.0' },
    optionalDependencies: { '@deepseek-ai/dsh-session': '^0.2.2-rc.3', '@deepseek-ai/unrelated': '2.0.0' },
  };
  normalizeWorkspaceDependencies(manifest, targets);
  assert.equal(manifest.dependencies['@deepseek-ai/cordis'], 'workspace:~');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], 'workspace:~');
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis-plugin-loader'], 'workspace:~');
  assert.equal(manifest.dependencies['external-package'], '^3.0.0');
  assert.equal(manifest.optionalDependencies['@deepseek-ai/unrelated'], '2.0.0');
  assert.equal(manifest.optionalDependencies['@deepseek-ai/dsh-session'], 'workspace:^0.2.2-rc.3');
  assert.throws(() => normalizeWorkspaceDependencies({ peerDependencies: { '@deepseek-ai/cordis-plugin-loader': '1.0.5' } }, targets), /requires 1\.0\.5, target workspace has 1\.1\.0/);
  for (const protocol of ['link:/absent', 'file:/absent', 'workspace:*']) {
    assert.throws(() => normalizeWorkspaceDependencies({ dependencies: { '@deepseek-ai/missing': protocol } }, targets), /Unknown staged workspace dependency/);
  }
});

test('nested provider content is hashed once with the product packages tree', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'companion-provider-hash-'));
  try {
    const provider = join(fixture, 'providers', 'openrouter');
    await mkdir(provider, { recursive: true });
    await writeFile(join(provider, 'package.json'), '{"version":"0.0.0"}\n');
    const before = await runtimeTreeFingerprint(fixture);
    await writeFile(join(provider, 'package.json'), '{"version":"0.0.0","changed":true}\n');
    assert.notEqual(await runtimeTreeFingerprint(fixture), before);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
