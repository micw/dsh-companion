import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DshClient, DshSessionBrowser, DshHttpError } from '../vscode/out/dshClient.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function createFixture(t, responseKind) {
  const directory = await mkdtemp(join(tmpdir(), 'companion-auth-preflight-'));
  const key = `companion-auth-test-${randomUUID()}`;
  const release = deferred(), baselineRequested = deferred();
  let factoryCalls = 0;
  globalThis[Symbol.for(key)] = { entered: () => { factoryCalls++; } };
  const module = join(directory, 'client.mjs');
  await writeFile(module, `export class DshWebClient { static async connect(options) {
    const fixture = globalThis[Symbol.for(${JSON.stringify(key)})];
    fixture.entered();
    if (${responseKind === 'valid'}) {
      const reply = await fetch(new URL('/api/session/list', options.origin), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'session/list', rpcId: 'owned-native-baseline', payload: { args: {} } }),
      });
      await reply.json();
    }
    throw Error('owned-sdk-factory-stop');
  } }`);
  const calls = [];
  const server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const envelope = JSON.parse(body);
      calls.push({ path: request.url, method: envelope.method, args: envelope.payload.args });
      if (request.url === '/api/session/list' && responseKind === 'valid') { baselineRequested.resolve(); await release.promise; }
      if (typeof responseKind === 'number') { response.writeHead(responseKind).end(); return; }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(responseKind === 'malformed' ? {} : {
        type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { options: [] } },
      }));
    })().catch(error => response.destroy(error));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    release.resolve(); delete globalThis[Symbol.for(key)];
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { module, origin, calls, release, baselineRequested, factoryCalls: () => factoryCalls };
}
const clients = {
  editor: fixture => DshClient.connect('test-cookie', undefined, new Proxy({}, { get: () => () => {} }), undefined, fixture.module, fixture.origin),
  browser: fixture => DshSessionBrowser.connect('test-cookie', fixture.module, () => {}, fixture.origin),
};
for (const [name, connect] of Object.entries(clients)) {
  for (const status of [401, 403]) test(`${name} rejects HTTP ${status} before entering the native SDK factory`, { timeout: 10000 }, async t => {
    const fixture = await createFixture(t, status);
    await assert.rejects(connect(fixture), error => error instanceof DshHttpError && error.status === status);
    assert.equal(fixture.factoryCalls(), 0);
    assert.deepEqual(fixture.calls, [{ path: '/api/permissionPresets/catalog', method: 'permissionPresets/catalog', args: {} }]);
  });
  test(`${name} performs no Session-list preflight and still waits for the native factory`, { timeout: 10000 }, async t => {
    const fixture = await createFixture(t, 'valid');
    let settled = false;
    const pending = connect(fixture);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await fixture.baselineRequested.promise;
    assert.equal(fixture.factoryCalls(), 1);
    assert.equal(settled, false);
    assert.deepEqual(fixture.calls, [
      { path: '/api/permissionPresets/catalog', method: 'permissionPresets/catalog', args: {} },
      { path: '/api/session/list', method: 'session/list', args: {} },
    ]);
    fixture.release.resolve();
    await assert.rejects(pending, /owned-sdk-factory-stop/);
  });
  test(`${name} rejects a malformed authenticated envelope before SDK assembly`, { timeout: 10000 }, async t => {
    const fixture = await createFixture(t, 'malformed');
    await assert.rejects(connect(fixture), /invalid response/);
    assert.equal(fixture.factoryCalls(), 0);
    assert.equal(fixture.calls.length, 1);
  });
}
