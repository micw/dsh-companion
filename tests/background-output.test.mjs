import assert from 'node:assert/strict';
import test from 'node:test';
import { BackgroundOutput } from '../vscode/out/backgroundOutput.js';

const request = id => ({ type: 'watchBackgroundOutput', id });
const row = id => ({ kind: 'command', id, canFollow: true, label: id, status: 'running' });

test('inspect only explicitly requested live outputs and discard stale callbacks', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], watchers = [], stopped = [];
  const output = new BackgroundOutput((id, text) => sent.push([id, text]));
  const client = { watchJobOutput(id, emit) { watchers.push(emit); return () => stopped.push(id); } };
  output.update([row('a'), row('b'), { ...row('child'), kind: 'agent' }, { ...row('off'), canFollow: false }]);
  assert.equal(output.receive({type: 'submit'}, client), false);
  for (const message of [request('other'), request('child'), request('off'), request({}), { ...request('a'), sessionId: 'other' }]) {
    assert.equal(output.receive(message, client), true);
  }
  assert.equal(watchers.length, 0);
  output.receive(request('a'), client);
  output.receive(request('a'), client);
  assert.equal(watchers.length, 1);
  watchers[0]('partial');
  watchers[0]('first');
  t.mock.timers.tick(80);
  watchers[0]('pending');
  output.receive(request('b'), client);
  watchers[0]('late');
  watchers[1]('second');
  t.mock.timers.tick(80);
  output.update([row('a')]);
  watchers[1]('gone');
  output.receive(request('a'), client);
  watchers[0]('stale same id');
  output.receive(request(null), client);
  output.close();
  assert.deepEqual(stopped, ['a', 'b', 'a']);
  assert.deepEqual(sent, [['a', 'first'], ['b', 'second']]);
});
