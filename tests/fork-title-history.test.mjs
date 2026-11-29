import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DshClient } from '../vscode/out/dshClient.js';
import { forkSourceTitle, isForkDraft, readForkTitlePage } from '../vscode/out/forkDraft.js';

const entry = (seq, type, data = {}) => ({ type: 'event', event: { seq, time: seq, type, data } });
const page = (records, hasMore = false, cursor = 20) => ({ records, hasMore, cursor });
function fixture(pages) {
  const requests = [];
  const canonical = { graph: { remote: { session: { events: async request => {
    requests.push(request);
    const next = pages.shift();
    return typeof next === 'function' ? next(request) : { ok: true, value: next };
  } } } } };
  const source = { canonical, canForkAt: seq => seq === 20,
    requireCanonical: () => canonical, requireSessionId: () => 'source' };
  return { source, requests, read: () => DshClient.prototype.forkTitleAt.call(source, 20) };
}

test('a historical fork selects the last title in its pinned page regardless of title source', () => {
  assert.deepEqual(readForkTitlePage(page([
    entry(1, 'session/title', { title: 'Initial', source: { kind: 'fallback' } }),
    entry(10, 'session/title', { title: 'Cookbook', source: { kind: 'user' } }),
    entry(18, 'session/title', { title: 'Recipe quantities', source: { kind: 'provider' } }),
    entry(20, 'turn/end'),
  ]), 20), { title: 'Recipe quantities' });
});

test('passive pagination finds a title outside the visible transcript without moving its cut', async () => {
  const f = fixture([
    page([entry(16, 'user/message'), entry(20, 'turn/end')], true),
    page([entry(5, 'user/message'), entry(12, 'assistant/message')], true),
    page([entry(0, 'user/message'), entry(1, 'session/title', { title: 'Cookbook' })]),
  ]);
  assert.equal(await f.read(), 'Cookbook');
  assert.deepEqual(f.requests, [
    { address: { kind: 'session', sessionId: 'source' }, throughSeq: 20 },
    { address: { kind: 'session', sessionId: 'source' }, throughSeq: 20, beforeSeq: 16 },
    { address: { kind: 'session', sessionId: 'source' }, throughSeq: 20, beforeSeq: 5 },
  ]);
});

test('an untitled prefix never substitutes the current or a later title', async () => {
  const f = fixture([page([entry(0, 'user/message'), entry(20, 'turn/end')])]);
  f.source.currentTitle = 'Later PHP task';
  assert.equal(await f.read(), undefined);
  assert.equal(forkSourceTitle(undefined), 'Untitled session');
});

test('serialized fork intent retains its historical label after the source changes', async () => {
  const f = fixture([page([entry(1, 'session/title', { title: 'Cookbook' }), entry(20, 'turn/end')])]);
  const draft = { draftId: randomUUID(), sourceSessionId: 'source', atSeq: 20,
    sourceTitle: forkSourceTitle(await f.read()) };
  f.source.currentTitle = 'New PHP vulnerabilities';
  const restored = JSON.parse(JSON.stringify(draft));
  assert.equal(isForkDraft(restored), true);
  assert.equal(restored.sourceTitle, 'Cookbook');
});

for (const [name, value, before] of [
  ['wrong cut', page([], false, 21)],
  ['future event', page([entry(21, 'session/title', { title: 'Future' })])],
  ['non-progressing cursor', page([entry(16, 'user/message')], true), 16],
  ['unordered records', page([entry(10, 'user/message'), entry(9, 'turn/end')])],
  ['empty continuing page', page([], true)],
  ['continuing past zero', page([entry(0, 'user/message')], true)],
  ['invalid title', page([entry(1, 'session/title', { title: '' })])],
  ['invalid event', page([{ type: 'transient', event: { seq: 1, type: 'session/title' } }])],
]) test(`fork title lookup rejects ${name} rather than guessing`, () => {
  assert.throws(() => readForkTitlePage(value, 20, before), /invalid fork-title history/);
});

test('a source closed during title retrieval cannot produce a new preview label', async () => {
  const f = fixture([() => {
    f.source.canonical = undefined;
    return { ok: true, value: page([entry(1, 'session/title', { title: 'Cookbook' })]) };
  }]);
  await assert.rejects(f.read(), /source was closed/);
});

test('a failed canonical read does not fall back to the current title', async () => {
  const f = fixture([() => ({ ok: false, error: { code: 'session/not-found', message: 'Unavailable' } })]);
  f.source.currentTitle = 'Later PHP task';
  await assert.rejects(f.read(), /session\/not-found/);
});

test('a cut absent from the current durable window is rejected before any read', async () => {
  const f = fixture([]);
  f.source.canForkAt = () => false;
  await assert.rejects(f.read(), /completed Turn/);
  assert.equal(f.requests.length, 0);
});

test('historical display labels fit serialized drafts without a split Unicode pair', () => {
  assert.equal(forkSourceTitle('x'.repeat(600)).length, 512);
  const title = forkSourceTitle('x'.repeat(511) + '\u{1F372}' + 'new');
  assert.equal(title, 'x'.repeat(511));
  assert.equal(isForkDraft({ draftId: randomUUID(), sourceSessionId: 'source', atSeq: 20, sourceTitle: title }), true);
});
