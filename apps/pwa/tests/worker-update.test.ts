import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('waiting worker activation is explicit and scoped to this deployed window', async () => {
  const handlers = new Map<string, (event: any) => void>(); let skips = 0;
  const scope = 'https://gateway.example.com/dsh/';
  vm.runInNewContext(await readFile(new URL('../src/sw.js', import.meta.url), 'utf8'), {
    self: { registration: { scope }, addEventListener: (name: string, handler: any) => handlers.set(name, handler), skipWaiting: async () => { skips++; } }, URL,
  });
  assert.equal(skips, 0);
  for (const [type, url] of [['OTHER', scope], ['ACTIVATE_UPDATE', 'https://other.invalid/dsh/'], ['ACTIVATE_UPDATE', 'https://gateway.example.com/other/']]) {
    handlers.get('message')!({ data: { type }, source: { url }, waitUntil: () => assert.fail('must not activate') });
  }
  let wait = false;
  handlers.get('message')!({ data: { type: 'ACTIVATE_UPDATE' }, source: { url: scope + '?runtime=r&session=s' }, waitUntil: () => { wait = true; } });
  assert.equal(skips, 1); assert.equal(wait, true);
});
