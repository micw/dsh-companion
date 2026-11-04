import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const { parseSettingsRequest } = createRequire(import.meta.url)('../vscode/out/settingsProtocol.js');
import { fixture } from './settings-fixture.mjs';
const snapshot = { routes: ['one', 'two'].map(id => ({ id, displayName: id, accountProvider: 'shared-account', model: 'gpt-image-2', operations: ['generate', 'edit'] })), enabledRoutes: [] };
test('image settings ingress allows only exact shared commands and bounded unique routes', () => {
  const parse = command => parseSettingsRequest({ type: 'settingsRequest', requestId: 1, operation: { kind: 'images', command } });
  assert.ok(parse({ kind: 'list' })); assert.ok(parse({ kind: 'configure', routes: [] }));
  for (const command of [{ kind: 'list', routes: [] }, { kind: 'configure', routes: ['one', 'one'] },
    { kind: 'configure', routes: Array.from({ length: 33 }, (_, i) => String(i)) },
    { kind: 'configure', routes: ['a'.repeat(257)] }, { kind: 'configure', routes: [], secret: 'never' }, { kind: 'generate' }]) assert.equal(parse(command), undefined);
});
function open() { const f = fixture(); f.ready(); f.button('Image generation').click(); f.reply({ images: structuredClone(snapshot) }); return f; }
test('image routes default disabled, save one ordered unique selection, preserve acknowledged order on refresh', () => {
  const f = open();
  let checks = f.content.querySelectorAll('input'); assert.ok(checks.every(c => !c.checked));
  checks[0].click(); f.content.querySelectorAll('input')[1].click();
  f.content.querySelectorAll('button').filter(b => b.textContent === 'Move up')[1].click();
  f.button('Save').click();
  const request = f.posts.filter(p => p.type === 'settingsRequest').at(-1);
  assert.deepEqual(request.operation, { kind: 'images', command: { kind: 'configure', routes: ['two', 'one'] } });
  f.reply({ images: { ...snapshot, enabledRoutes: ['two', 'one'] } }, request);
  f.button('Refresh').click(); f.reply({ images: { ...snapshot, enabledRoutes: ['two', 'one'] } });
  assert.match(f.content.querySelectorAll('article')[0].textContent, /two/);
  assert.ok(f.content.querySelectorAll('input').every(c => c.checked));
});
test('old Runtime image namespace failure stays local and never requests restart', () => {
  const f = fixture(); f.ready(); f.button('Image generation').click();
  const request = f.posts.filter(p => p.type === 'settingsRequest').at(-1);
  f.send({ type: 'settingsFailed', requestId: request.requestId, generation: 1 });
  assert.match(f.content.textContent, /unavailable in this Runtime/);
  assert.ok(!f.posts.some(p => /restart/i.test(p.type)));
  f.button('Models').click(); assert.match(f.content.textContent, /Work/);
});
test('uncertain image save is not retried or rolled back; explicit refresh reconciles it', () => {
  const f = open(); f.content.querySelectorAll('input')[0].click(); f.button('Save').click();
  const request = f.posts.filter(p => p.type === 'settingsRequest').at(-1);
  f.send({ type: 'settingsFailed', requestId: request.requestId, generation: 1 });
  const count = f.posts.length; f.button('Save').click();
  assert.equal(f.posts.filter(p => p.type === 'settingsRequest').at(-1).requestId, request.requestId);
  assert.ok(f.posts.length >= count);
  f.button('Refresh').click(); f.reply({ images: { ...snapshot, enabledRoutes: ['one'] } });
  assert.equal(f.content.querySelectorAll('input')[0].checked, true);
});
test('image navigation restores without retaining a selection draft', () => {
  const f = fixture({ category: 'images', routes: ['secret-draft'], scroll: 12 });
  f.connected();
  const request = f.posts.find(p => p.type === 'settingsRequest' && p.operation.kind === 'images');
  assert.ok(request); f.reply({ images: snapshot }, request);
  assert.ok(f.content.querySelectorAll('input').every(c => !c.checked));
  assert.equal(f.api.restoredView({ category: 'images', routes: ['draft'] }).routes, undefined);
});
test('image projection rejects unknown metadata and duplicate route selections', () => {
  const f = fixture(); assert.equal(f.api.imagesValid(snapshot), true);
  assert.equal(f.api.imagesValid({ ...snapshot, enabledRoutes: ['one', 'one'] }), false);
  assert.equal(f.api.imagesValid({ ...snapshot, credentials: 'never' }), false);
});
