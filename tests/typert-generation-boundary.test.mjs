import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const json = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'));

test('Typert metadata identity bridge is confined to the generator aggregate', async () => {
  const base = await json('tsconfig.base.json');
  const host = await json('tsconfig.host.json');
  const protocol = '@deepseek-ai/dsh-typert-protocol';
  assert.equal(base.compilerOptions.paths[protocol], undefined);
  assert.deepEqual(host.compilerOptions.paths[protocol], ['./typert-protocol.d.ts']);
  for (const [name, paths] of Object.entries(base.compilerOptions.paths)) {
    assert.deepEqual(host.compilerOptions.paths[name], paths, `${name} stays available to generation`);
  }
  for (const reference of host.references) {
    const config = await json(`${reference.path}/tsconfig.json`);
    assert.equal(config.extends, '../../tsconfig.base.json');
    assert.equal(config.compilerOptions?.paths?.[protocol], undefined);
  }
});

test('Remote packages publish the declaration maps emitted by the target generator', async () => {
  const host = await json('tsconfig.host.json');
  let remotePackages = 0;
  for (const reference of host.references) {
    const manifest = await json(`${reference.path}/package.json`);
    if (manifest.exports?.['./remote'] === undefined) continue;
    remotePackages++;
    assert.ok(manifest.files.includes('lib/typert.remote-client.d.ts.map'), manifest.name);
    assert.equal(manifest.exports['./remote'].types, './lib/typert.remote-client.d.ts');
    assert.equal(manifest.exports['./remote'].default, './lib/typert.remote-client.js');
  }
  assert.ok(remotePackages >= 6);
});
