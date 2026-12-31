import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntimeHandover, HandoverUnconfirmed } from '../vscode/out/runtimeHandover.js';
import { activateWithHandover, assertNoPendingHandover } from '../vscode/out/runtimeHandoverActivation.js';

const intent = {
  transactionId: '1cf0f810-216f-4e73-8c0b-33e24d37e8d0',
  sourceDeploymentId: 'source-id',
  targetDeploymentId: 'target-id',
  targetDirectory: join(tmpdir(), 'candidate'),
};
const { targetDirectory, ...identity } = intent;
const status = state => ({ ...identity, state, checkpointCount: 2 });

async function fixture(t, answer, expectedArgs = intent) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/?token=launch-secret' && req.method === 'GET') {
      requests.push('bootstrap');
      res.writeHead(303, { 'set-cookie': 'dsh-auth-example=cookie-secret; HttpOnly', location: '/never-follow' }).end();
      return;
    }
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.cookie, 'dsh-auth-example=cookie-secret');
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.headers.origin, `http://${req.headers.host}`);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      assert.equal(req.url, `/api/${request.method}`);
      assert.equal(request.type, 'client-request');
      assert.match(request.rpcId, /^[0-9a-f-]{36}$/u);
      if (expectedArgs !== null) assert.deepEqual(request.payload, { args: { request: expectedArgs } });
      requests.push(request.method);
      const { http = 200, body, headers } = answer(request);
      res.writeHead(http, { 'content-type': 'application/json', ...headers }).end(body);
    } catch (error) {
      requests.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { requests, runtime: { origin, bootstrapUrl: async () => `${origin}/?token=launch-secret` } };
}

function reply(request, result, rpcId = request.rpcId) {
  return { body: JSON.stringify({ type: 'server-response', rpcId, result }) };
}

function unavailable(request) {
  return { ok: false, error: {
    code: 'gateway/invocation-unavailable',
    message: `typert gateway: ${request.method}: no active Remote method exports this endpoint`,
    details: { endpoint: request.method },
  } };
}

test('exchanges separate owner cookies and sends commit only to the candidate after publication', async t => {
  const source = await fixture(t, request => reply(request, {
    ok: true, value: status(request.method.endsWith('/abort') ? 'aborted' : 'prepared'),
  }));
  const candidate = await fixture(t, request => reply(request, { ok: true, value: status('committed') }));
  const path = await mkdtemp(join(tmpdir(), 'dsh-companion-handover-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const active = join(path, 'active.json');
  const handover = createRuntimeHandover(intent);
  assert.deepEqual(await handover.prepare(source.runtime), status('prepared'));
  assert.deepEqual(await handover.status(source.runtime), { capability: 'supported', status: status('prepared') });
  await assert.rejects(handover.commitAfterPublication(candidate.runtime, active), /published candidate active record/u);
  await writeFile(active, JSON.stringify({ formatVersion: 1, directory: join(path, 'old') }));
  await assert.rejects(handover.commitAfterPublication(candidate.runtime, active), /published candidate active record/u);
  assert.deepEqual(candidate.requests, []);
  await writeFile(active, JSON.stringify({ formatVersion: 1, directory: targetDirectory }));
  assert.deepEqual(await handover.commitAfterPublication(candidate.runtime, active), status('committed'));
  assert.deepEqual(source.requests, ['bootstrap', 'companionHandover/prepare', 'bootstrap', 'companionHandover/status']);
  assert.deepEqual(candidate.requests, ['bootstrap', 'companionHandover/commit']);
});

test('accepts an explicitly absent transaction and an acknowledged source abort', async t => {
  const { runtime } = await fixture(t, request => reply(request, {
    ok: true, value: status(request.method.endsWith('/abort') ? 'aborted' : 'absent'),
  }));
  const handover = createRuntimeHandover(intent);
  assert.deepEqual(await handover.status(runtime), { capability: 'supported', status: status('absent') });
  assert.deepEqual(await handover.abort(runtime), status('aborted'));
});

test('only the exact correlated missing-descriptor fault on status means unavailable capability', async t => {
  const { runtime } = await fixture(t, request => reply(request, unavailable(request)));
  const handover = createRuntimeHandover(intent);
  assert.deepEqual(await handover.status(runtime), { capability: 'unavailable' });
  await assert.rejects(handover.prepare(runtime), HandoverUnconfirmed);
});

for (const [description, answer] of [
  ['HTTP redirect', () => ({ http: 307, headers: { location: '/never-follow' } })],
  ['HTTP 404', () => ({ http: 404 })],
  ['HTTP 403', () => ({ http: 403, body: 'cookie-secret' })],
  ['malformed JSON', () => ({ body: 'launch-secret' })],
  ['mismatched RPC id', request => reply(request, unavailable(request), 'wrong')],
  ['mismatched transaction', request => reply(request, { ok: true, value: { ...status('prepared'), transactionId: 'wrong' } })],
  ['unknown state', request => reply(request, { ok: true, value: status('secret-state') })],
  ['invalid checkpoint count', request => reply(request, { ok: true, value: { ...status('prepared'), checkpointCount: -1 } })],
  ['different gateway failure with the same code', request => {
    const failure = unavailable(request);
    failure.error.message = 'cookie-secret';
    return reply(request, failure);
  }],
]) {
  test(`fails closed without exposing diagnostics for ${description}`, async t => {
    const { runtime } = await fixture(t, answer);
    await assert.rejects(createRuntimeHandover(intent).status(runtime), error => {
      assert.ok(error instanceof HandoverUnconfirmed);
      assert.equal(error.message, 'DSH planned handover status was not confirmed');
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test('does not retry a commit that lacks a definitive acknowledgement', async t => {
  const path = await mkdtemp(join(tmpdir(), 'dsh-companion-handover-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const active = join(path, 'active.json');
  await writeFile(active, JSON.stringify({ formatVersion: 1, directory: targetDirectory }));
  const { runtime, requests } = await fixture(t, request => reply(request, { ok: true, value: status('committing') }));
  await assert.rejects(createRuntimeHandover(intent).commitAfterPublication(runtime, active), HandoverUnconfirmed);
  assert.deepEqual(requests, ['bootstrap', 'companionHandover/commit']);
});

test('rejects a foreign bootstrap authority and drops errors thrown by bootstrap', async t => {
  const { runtime, requests } = await fixture(t, () => assert.fail('unexpected RPC'));
  const handover = createRuntimeHandover(intent);
  for (const bootstrapUrl of [
    async () => 'http://localhost:42/?token=launch-secret',
    async () => { throw new Error('launch-secret'); },
  ]) {
    await assert.rejects(handover.status({ ...runtime, bootstrapUrl }), { message: 'DSH planned handover status was not confirmed' });
  }
  assert.deepEqual(requests, []);
});

async function lifecycleFixture(t, { legacy, prepareState = 'prepared', commitState = 'committed', statusAfterCommit = 'prepared', committedCount = 2 } = {}) {
  const location = await mkdtemp(join(tmpdir(), 'dsh-handover-lifecycle-'));
  t.after(() => rm(location, { recursive: true, force: true }));
  const root = join(location, 'handover');
  const activeRecord = join(location, 'active.json');
  const targetDirectory = join(location, 'target');
  const actions = [];
  let wireIntent;
  const document = request => ({ formatVersion: 1, protocolVersion: 1, ...request });
  const mark = async (request, name) => {
    const file = join(root, request.transactionId, `${name}.json`);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), document(request));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  };
  const body = (rpc, state) => {
    const { targetDirectory: _, ...ids } = rpc.payload.args.request;
    return reply(rpc, { ok: true, value: { ...ids, state, checkpointCount: state === 'absent' ? 0 : state === 'committed' ? committedCount : 2 } });
  };
  const source = await fixture(t, rpc => {
    if (rpc.method.endsWith('/status')) return legacy ? reply(rpc, unavailable(rpc)) : body(rpc, 'absent');
    wireIntent = rpc.payload.args.request;
    actions.push('prepare');
    return body(rpc, prepareState);
  }, null);
  const candidate = await fixture(t, rpc => {
    assert.deepEqual(rpc.payload.args.request, wireIntent);
    if (rpc.method.endsWith('/status')) return body(rpc, actions.includes('commit') ? statusAfterCommit : 'prepared');
    actions.push('commit');
    return body(rpc, commitState);
  }, null);
  const options = {
    root, activeRecord, source: source.runtime, sourceDeploymentId: 'source-id', targetDirectory,
    async stopAndVerifySource() {
      await mark(wireIntent, 'intent');
      await assert.rejects(stat(join(root, wireIntent.transactionId, 'source-stopped.json')), { code: 'ENOENT' });
      actions.push('verified-stop');
    },
    async startCandidate(deploymentId, transactionId) {
      assert.equal(deploymentId, wireIntent.targetDeploymentId);
      assert.notEqual(deploymentId, wireIntent.sourceDeploymentId);
      assert.equal(transactionId, wireIntent.transactionId);
      await mark(wireIntent, 'source-stopped');
      actions.push('start-candidate');
      return candidate.runtime;
    },
    async publishActive() {
      actions.push('publish-active');
      await writeFile(activeRecord, JSON.stringify({ formatVersion: 1, directory: targetDirectory }));
    },
    releaseCandidate(value) {
      assert.equal(value, candidate.runtime);
      actions.push('release-candidate-lease');
    },
  };
  return { actions, root, activeRecord, options, candidate: candidate.runtime };
}

test('durably binds one transaction to distinct source and candidate incarnations before transferring ownership', async t => {
  const f = await lifecycleFixture(t);
  assert.equal(await activateWithHandover(f.options), f.candidate);
  assert.deepEqual(f.actions, ['prepare', 'verified-stop', 'start-candidate', 'publish-active', 'commit']);
  await assertNoPendingHandover(f.root);
});

test('a legacy source is not stopped and no continuation intent is recorded', async t => {
  const f = await lifecycleFixture(t, { legacy: true });
  await assert.rejects(activateWithHandover(f.options), /does not qualify/u);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(await readdir(f.root), []);
});

test('an unconfirmed prepare does not stop the source and blocks another replacement', async t => {
  const f = await lifecycleFixture(t, { prepareState: 'preparing' });
  await assert.rejects(activateWithHandover(f.options), HandoverUnconfirmed);
  assert.deepEqual(f.actions, ['prepare']);
  await assert.rejects(activateWithHandover(f.options), /Unresolved/u);
  assert.deepEqual(f.actions, ['prepare']);
});

test('a lost commit acknowledgement settles through status without sending commit twice', async t => {
  const f = await lifecycleFixture(t, { commitState: 'committing', statusAfterCommit: 'committed' });
  assert.equal(await activateWithHandover(f.options), f.candidate);
  assert.deepEqual(f.actions, ['prepare', 'verified-stop', 'start-candidate', 'publish-active', 'commit']);
  await assertNoPendingHandover(f.root);
});

test('a mismatching checkpoint count cannot settle an acknowledged commit', async t => {
  const f = await lifecycleFixture(t, { committedCount: 1 });
  await assert.rejects(activateWithHandover(f.options), /checkpoint count changed/u);
  await assert.rejects(assertNoPendingHandover(f.root), /Unresolved/u);
  assert.deepEqual(f.actions, ['prepare', 'verified-stop', 'start-candidate', 'publish-active', 'commit', 'release-candidate-lease']);
});

test('an unconfirmed commit leaves active publication and the candidate intact', async t => {
  const f = await lifecycleFixture(t, { commitState: 'committing' });
  await assert.rejects(activateWithHandover(f.options), HandoverUnconfirmed);
  assert.deepEqual(f.actions, ['prepare', 'verified-stop', 'start-candidate', 'publish-active', 'commit', 'release-candidate-lease']);
  assert.equal(JSON.parse(await readFile(f.activeRecord, 'utf8')).directory, f.options.targetDirectory);
  await assert.rejects(assertNoPendingHandover(f.root), /Unresolved/u);
});
