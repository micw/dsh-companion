import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { assertPnpmVersion } from '../scripts/ci/build-metadata.mjs';

const root = new URL('../', import.meta.url);

test('CI package-manager admission follows the product pin and rejects stale versions', async () => {
  const product = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(product.engines.node, '^24.22.3 || >=26.13.1');
  assert.equal(product.packageManager, 'pnpm@11.28.5');
  assert.doesNotThrow(() => assertPnpmVersion('11.28.5', product.packageManager));
  for (const version of ['11.7.0', '11.28.4', '12.0.0', '11.28.5-extra', '']) {
    assert.throws(() => assertPnpmVersion(version, product.packageManager), /CI requires pnpm@11\.28\.5/u);
  }
});

test('workflow installations, dependency cache keys, SEA target and container use the reviewed toolchain', async () => {
  const product = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const pnpm = product.packageManager.slice('pnpm@'.length);
  for (const name of ['build-release', 'gateway']) {
    const workflow = await readFile(new URL(`.github/workflows/${name}.yml`, root), 'utf8');
    const installs = [...workflow.matchAll(/version: (\d+\.\d+\.\d+)/gu)].map(match => match[1]);
    assert.ok(installs.includes(pnpm));
    assert.ok(installs.every(version => version === pnpm || version === '24.22.3'));
    assert.doesNotMatch(workflow, /11\.7\.0/u);
    const nodePins = [...workflow.matchAll(/node-version: (\S+)/gu)].map(match => match[1]);
    assert.ok(nodePins.length > 0);
    assert.ok(nodePins.every(version => version === '24.22.3'));
    assert.match(workflow, /pnpm\/action-setup@f40ffcd9367d9f12939873eb1018b921a783ffaa/u);
    assert.match(workflow, /actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020/u);
  }
  const release = await readFile(new URL('.github/workflows/build-release.yml', root), 'utf8');
  assert.ok(release.includes(`pnpm-\${{ runner.os }}-${pnpm}-`));
  const builder = await readFile(new URL('runtime/dsh/scripts/build-linux.mjs', root), 'utf8');
  assert.match(builder, /node24-linux-x64/u);
  const dockerfile = await readFile(new URL('apps/gateway/Dockerfile', root), 'utf8');
  assert.match(dockerfile, /^FROM node:24\.22\.3-bookworm-slim@sha256:[a-f0-9]{64}$/mu);
  assert.doesNotMatch(dockerfile, /^RUN .*\b(?:pnpm|corepack|npm install)\b/mu);
});
