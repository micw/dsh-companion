import assert from 'node:assert/strict';
import test from 'node:test';
import { DshClient, isGoalCommand } from '../vscode/out/dshClient.js';

const ok = result => ({ ok: true, value: { commandId: 'cmd-1', result } });
function fixture({ preview, child, phase = 'connected', draft = false } = {}) {
  const calls = [];
  const graph = {
    connection: { state: { getSnapshot: () => phase, subscribe: () => () => {} } },
    sessions: { subagentAddress: () => child },
    remote: { commands: { execute: (...args) => { calls.push(args); return ok({ kind: 'success', text: 'Goal resumed' }); } } },
  };
  const session = { getSnapshot: () => ({ openState: 'open', running: true }),
    beginSubmission: () => assert.fail('command entered the prompt queue'), prompt: () => assert.fail('command reached model') };
  const client = new DshClient(undefined, { status() {} }, undefined, { graph, binding: { session }, disposers: [] }, undefined, preview);
  if (!draft) client.sessionIdValue = 'root';
  return { client, calls, graph };
}

test('only the exact goal command is eligible; DSH owns subcommand parsing', async () => {
  const { client, calls } = fixture();
  for (const text of ['/goals', '/goal.md', '/goal/abc', 'show /goal resume', '/compact', '/goal:resume', '/Goal', '/goal\u00a0pause']) {
    assert.equal(isGoalCommand(text), false);
    await assert.rejects(client.executeGoalCommand(text), /Expected/);
  }
  assert.deepEqual(calls, []);
  for (const line of ['/goal', '/goal resume', '/goal pause', '/goal clear', '/goal edit a new goal', '/goal\nnew objective']) {
    assert.equal(isGoalCommand(line), true);
    assert.deepEqual(await client.executeGoalCommand(line), { kind: 'success', text: 'Goal resumed' });
    assert.deepEqual(calls.at(-1), ['root', line, []]);
  }
  assert.equal(calls.length, 6);
});

test('fresh objective binds a Session first and forwards image attachments to the command', async () => {
  const { client, calls } = fixture({ draft: true });
  let creates = 0;
  client.ensureSession = async () => { creates++; client.sessionIdValue = 'created'; };
  assert.equal((await client.executeGoalCommand('/goal resume')).kind, 'error');
  assert.equal(creates, 0);
  const image = { mediaType: 'image/png', data: 'AQID', name: 'sample.png' };
  await client.executeGoalCommand('/goal inspect', [image]);
  assert.deepEqual(calls, [['created', '/goal inspect', [{ type: 'image', ...image }]]]);
});

test('fork preview, child and disconnected clients cannot dispatch commands', async () => {
  for (const options of [{ preview: 30 }, { child: {} }, { phase: 'connecting' }]) {
    const { client, calls } = fixture(options);
    await assert.rejects(client.executeGoalCommand('/goal resume'));
    assert.deepEqual(calls, []);
  }
});

test('errors remain direct results; malformed and lost replies never retry or submit prompts', async () => {
  const { client, graph } = fixture();
  const error = { kind: 'error', text: 'Already paused' };
  graph.remote.commands.execute = () => ok(error);
  assert.deepEqual(await client.executeGoalCommand('/goal pause'), error);
  graph.remote.commands.execute = () => ({ ok: true, value: undefined });
  assert.equal((await client.executeGoalCommand('/goal')).kind, 'error');
  for (const bad of [ok({ kind: ['success'] }), ok({ kind: 'success', text: 3 }), { ok: false }, null]) {
    let count = 0;
    graph.remote.commands.execute = () => { count++; return bad; };
    await assert.rejects(client.executeGoalCommand('/goal clear'), /not confirmed/);
    assert.equal(count, 1);
  }
});
