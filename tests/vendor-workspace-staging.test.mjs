import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { normalizeWorkspaceDependencies } from '../runtime/dsh/scripts/stage-companion.mjs';

const execute = promisify(execFile);

test('pnpm resolves staged Cordis and loader peers to one local vendor closure offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'companion-vendor-resolution-'));
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture-workspace', private: true }));
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - vendor/*\n  - packages/*\n');
    const targets = new Map([
      ['@deepseek-ai/cordis', { version: '4.1.0', vendor: true }],
      ['@deepseek-ai/cordis-plugin-loader', { version: '1.1.0', vendor: true }],
    ]);
    const plugin = {
      name: '@dsh-companion/fixture', version: '0.0.0', private: true,
      dependencies: { '@deepseek-ai/cordis-plugin-loader': 'link:/not-the-installed-target' },
      peerDependencies: { '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/cordis-plugin-loader': '1.1.0' },
    };
    normalizeWorkspaceDependencies(plugin, targets);
    for (const [path, manifest] of [
      ['vendor/cordis', { name: '@deepseek-ai/cordis', version: '4.1.0' }],
      ['vendor/loader', { name: '@deepseek-ai/cordis-plugin-loader', version: '1.1.0', peerDependencies: { '@deepseek-ai/cordis': 'workspace:~' } }],
      ['packages/plugin', plugin],
    ]) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, 'package.json'), JSON.stringify(manifest));
    }
    const env = { ...process.env, CI: '1' };
    delete env.NODE_OPTIONS;
    await execute('pnpm', ['install', '--offline', '--ignore-scripts', '--config.manage-package-manager-versions=false', '--config.update-notifier=false'], { cwd: root, env });
    assert.equal(await realpath(join(root, 'packages/plugin/node_modules/@deepseek-ai/cordis')), join(root, 'vendor/cordis'));
    assert.equal(await realpath(join(root, 'packages/plugin/node_modules/@deepseek-ai/cordis-plugin-loader')), join(root, 'vendor/loader'));
    assert.equal(await realpath(join(root, 'vendor/loader/node_modules/@deepseek-ai/cordis')), join(root, 'vendor/cordis'));
    const lock = await readFile(join(root, 'pnpm-lock.yaml'), 'utf8');
    assert.ok(lock.includes('link:../../vendor/cordis'));
    assert.ok(lock.includes('link:../../vendor/loader'));
    assert.equal(/(?:registry\.npmjs\.org|integrity:|cordis@4\.1\.0|cordis-plugin-loader@1\.[01]\.)/u.test(lock), false, 'no registry Cordis/loader instances enter the lock');
  } finally { await rm(root, { recursive: true, force: true }); }
});
