import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAttentionPublisher, validAttention } from '../dist/gateway.mjs';
const frame = { type: 'attention', eventId: 'event-1', sessionId: 'session-1', kind: 'completed', summary: '<script>secret model output</script>' };
test('ntfy disabled by default and strict bounded frame validation', async () => {
  let called = false; const publisher = createAttentionPublisher({}, 'https://example.org/dsh', async () => { called = true; }); await publisher.publish('runtime-1', frame); assert.equal(called, false);
  assert.equal(validAttention(frame), true);
  for (const value of [{ ...frame, kind: 'other' }, { ...frame, sessionId: '../secret' }, { ...frame, click: 'https://evil.org' }, { ...frame, summary: 'a'.repeat(513) }, { ...frame, eventId: '' }]) assert.equal(validAttention(value), false);
  assert.throws(() => createAttentionPublisher({ url: 'http://example.org/topic' }, 'https://example.org/dsh'));
  assert.throws(() => createAttentionPublisher({ url: 'https://example.org/topic?token=secret' }, 'https://example.org/dsh'));
  assert.throws(() => createAttentionPublisher({ url: 'https://example.org/a/b' }, 'https://example.org/dsh'));
  assert.throws(() => createAttentionPublisher({ token: 'bad\r\nheader' }, 'https://example.org/dsh'));
});
test('ntfy deduplicates runtime and event, constructs safe click and never forwards summary or gateway credentials', async () => {
  const requests = []; const publisher = createAttentionPublisher({ url: 'https://ntfy.example/topic', token: 'ntfy-auth' }, 'https://gateway.example/dsh', async (url, options) => { requests.push({ url, options }); return new Response('ok'); });
  await publisher.publish('runtime-1', frame); await publisher.publish('runtime-1', frame); await publisher.publish('runtime-2', frame);
  assert.equal(requests.length, 2); const { options } = requests[0]; assert.equal(options.headers.Click, 'https://gateway.example/dsh/?runtime=runtime-1&session=session-1'); assert.equal(options.headers.Authorization, 'Bearer ntfy-auth'); assert.equal(options.redirect, 'error'); assert.ok(Buffer.byteLength(options.body) < 1024); assert.equal(options.body.includes('secret'), false); assert.equal(options.body.includes('<script>'), false);
  publisher.close(); await publisher.publish('runtime-3', frame); assert.equal(requests.length, 2);
});
test('ntfy failed publish is swallowed without retry and dedup is bounded with TTL', async () => {
  let count = 0; const publisher = createAttentionPublisher({ url: 'http://localhost/topic', maxEntries: 1, ttlMs: 10 }, 'https://example.org/dsh', async () => { count++; throw new Error('network failure'); });
  await publisher.publish('runtime-1', frame); await publisher.publish('runtime-1', frame); assert.equal(count, 1);
  await publisher.publish('runtime-2', frame); await publisher.publish('runtime-1', frame); assert.equal(count, 3);
  const now = Date.now; Date.now = () => now() + 20;
  try { await publisher.publish('runtime-1', frame); assert.equal(count, 4); } finally { Date.now = now; }
});
test('ntfy timeout aborts and does not reject the caller', async () => {
  let aborted = false; const publisher = createAttentionPublisher({ url: 'https://ntfy.example/topic', timeoutMs: 10 }, 'https://example.org/dsh', async (_url, options) => new Promise((_resolve, reject) => { options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }); }));
  const keeper = setTimeout(() => {}, 1000);
  try { await publisher.publish('runtime-1', frame); assert.equal(aborted, true); } finally { clearTimeout(keeper); publisher.close(); }
});
