import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './settings-fixture.mjs';
const snapshot = { revision: 0, enabled: false, gatewayUrl: 'https://gateway.example/', displayName: 'runtime-host', runtimeId: 'runtime-one', tokenConfigured: true, tokenWritable: true, state: 'disabled' };
const requests = f => f.posts.filter(p => p.type === 'remoteSettingsRequest');
function reply(f, patch = {}, request = requests(f).at(-1), generation = 1) {
  f.send({ type: 'remoteSettingsState', requestId: request.requestId, generation, snapshot: { ...snapshot, ...patch } });
}
function ready() { const f = fixture({ category: 'remote' }); f.connected(); reply(f); return f; }
test('Remote loads independently and restores navigation without drafts or tokens', () => {
  const f = ready(); assert.equal(requests(f)[0].command.kind, 'load');
  assert.match(f.content.textContent, /runtime-one/);
  f.content.querySelector('input[type="password"]').input('private-token-01234567890123456789'); f.content.dispatch('scroll');
  assert.deepEqual(f.saved(), { category: 'remote', scroll: 0 });
  assert.equal(f.api.remoteValid({ ...snapshot, token: 'secret' }), false);
  assert.equal(f.api.remoteValid({ ...snapshot, gatewayUrl: '', runtimeId: '' }), true);
  assert.equal(f.posts.some(p => p.type === 'settingsRequest'), false);
  for (const state of [null, 'unknown', {}, 1]) assert.equal(f.api.remoteValid({ ...snapshot, state }), false);
});
test('polling never overlaps or wipes a dirty form or entered password', () => {
  const f = ready(); const name = f.content.querySelector('input[type="text"]'); const token = f.content.querySelector('input[type="password"]');
  name.input('draft'); token.input('private-token-01234567890123456789'); f.poll(); const count = requests(f).length; f.poll(); assert.equal(requests(f).length, count);
  reply(f, { state: 'retrying' }); assert.equal(name.value, 'draft'); assert.equal(token.value, 'private-token-01234567890123456789'); assert.match(f.content.textContent, /retrying/);
  f.button('Save / Connect').click(); assert.equal(token.value, '');
  assert.deepEqual(requests(f).at(-1).command, { kind: 'save', revision: 0, enabled: true, gatewayUrl: snapshot.gatewayUrl, displayName: 'draft', token: 'private-token-01234567890123456789' });
  reply(f, { revision: 1, enabled: true, state: 'connecting', displayName: 'draft' });
  f.button('Save / Connect').click(); assert.equal('token' in requests(f).at(-1).command, false);
});
test('dirty disconnect requires save or confirmed discard and persists disabled', () => {
  const f = ready(); f.content.querySelector('input[type="text"]').input('draft'); const count = requests(f).length;
  f.button('Disconnect').click(); assert.equal(requests(f).length, count); assert.match(f.content.textContent, /Save or discard/);
  f.button('Discard').click(); const discard = f.posts.at(-1); assert.equal(discard.type, 'settingsDiscardRequest');
  f.send({ type: 'settingsDiscardResult', requestId: discard.requestId, accepted: true }); reply(f);
  f.button('Disconnect').click(); assert.deepEqual(requests(f).at(-1).command, { kind: 'disconnect', revision: 0 });
  reply(f); assert.match(f.content.textContent, /Disabled/);
});
test('external configuration refresh updates pristine fields but marks dirty drafts stale', () => {
  const f = ready(); const first = f.content.querySelector('input[type="text"]'); f.poll(); reply(f, { revision: 1, displayName: 'external' });
  const name = f.content.querySelector('input[type="text"]'); assert.notEqual(name, first); assert.equal(name.value, 'external');
  name.input('draft'); const token = f.content.querySelector('input[type="password"]'); token.input('private-token-01234567890123456789');
  f.connected(1, 'disconnected'); f.connected(2); reply(f, { revision: 2, displayName: 'elsewhere' }, requests(f).at(-1), 2);
  assert.equal(name.value, 'draft'); assert.equal(token.value, 'private-token-01234567890123456789'); assert.match(f.content.textContent, /changed in another window/);
  assert.equal(f.button('Save').disabled, true); assert.equal(f.button('Disconnect').disabled, true); assert.equal(f.button('Discard').disabled, false);
});
test('late Remote save cannot clear a new category draft', () => {
  const f = ready(); f.content.querySelector('input[type="text"]').input('remote-draft'); f.button('Save').click(); const pending = requests(f).at(-1);
  f.button('Models').click(); const discard = f.posts.at(-1); f.send({ type: 'settingsDiscardResult', requestId: discard.requestId, accepted: true }); f.ready();
  f.button('Manage').click(); f.content.querySelector('input[type="text"]').input('model-draft'); const count = f.posts.filter(p => p.type === 'settingsDirty' && !p.dirty).length;
  reply(f, { revision: 1, displayName: 'remote-draft' }, pending);
  assert.equal(f.posts.filter(p => p.type === 'settingsDirty' && !p.dirty).length, count); assert.equal(f.content.querySelector('input[type="text"]').value, 'model-draft');
});
test('canonical URL save and indeterminate mutation timeout prevent blind retry', () => {
  const f = ready(); f.content.querySelector('input[type="url"]').input('https://gateway.example'); f.button('Save').click();
  assert.equal(requests(f).at(-1).command.gatewayUrl, 'https://gateway.example/');
  f.timeout(); assert.equal(f.button('Save').disabled, true); assert.equal(f.button('Disconnect').disabled, true);
  f.poll(); reply(f, { revision: 1 }); assert.equal(f.button('Save').disabled, true); assert.equal(requests(f).at(-1).command.kind, 'load');
});
test('reconnection ignores obsolete generations and safe malformed snapshots', () => {
  const f = ready(); f.poll(); const stale = requests(f).at(-1); f.connected(1, 'disconnected'); f.connected(2);
  reply(f, { displayName: 'stale-private' }, stale); assert.doesNotMatch(f.content.textContent, /stale-private/);
  reply(f, { state: 'unsafe-state' }, requests(f).at(-1), 2); assert.doesNotMatch(f.content.textContent, /unsafe-state/); assert.match(f.content.textContent, /upgraded Companion Runtime/);
});
