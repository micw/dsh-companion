import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSessionSearchIndex, IndexError } from '../lib/index.js'

const doc = (seq, text, type = 'user/message', surface = 'current', time = seq * 10) => ({ seq, time, type, surface, text })
const snapshot = (sessionId, documents, options = {}) => ({
  sessionId, documents, header: { sessionId }, createdAt: 10, cwd: '/workspace', parent: null,
  live: false, persisted: true, ...options,
})
const code = code => error => error instanceof IndexError && error.code === code

function index(t) {
  const i = createSessionSearchIndex()
  t.after(() => i.close())
  return i
}

test('initializes a missing configured index parent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-search-parent-test-'))
  const directory = join(root, 'companion-search')
  const i = createSessionSearchIndex({ directory })
  t.after(async () => { await i.close(); await rm(root, { recursive: true }) })
  await i.replace(snapshot('a', [doc(1, 'cookbook')]))
  assert.equal((await i.query({ query: 'cookbook' })).hits.length, 1)
  await i.close()
  assert.deepEqual(await readdir(directory), [])
})

test('ranks only allowed documents and returns original event anchors and committed header', async t => {
  const i = index(t)
  await i.replace(snapshot('a', [
    doc(3, 'We should discuss the café.'),
    doc(4, 'cafe cafe', 'assistant/message'),
    doc(12, 'Café title', 'session/title'),
    doc(13, 'toolsecret', 'tool/result'),
    doc(14, 'streamsecret', 'assistant/stream'),
  ]))
  const grouped = await i.query({ query: 'CAFE' })
  assert.equal(grouped.hits.length, 1)
  assert.equal(grouped.hits[0].sessionId, 'a')
  const events = await i.query({ query: 'café', sessionId: 'a' })
  assert.deepEqual(events.session, { sessionId: 'a' })
  assert.deepEqual(events.hits.map(({ seq, time, type }) => [seq, time, type]).sort((a, b) => a[0] - b[0]), [
    [3, 30, 'user/message'], [4, 40, 'assistant/message'], [12, 120, 'session/title'],
  ])
  for (const query of ['toolsecret', 'streamsecret', 'cafe OR toolsecret', '""*()', 'cafe NEGATIVE:foo']) {
    assert.deepEqual((await i.query({ query })).hits, [])
  }
})

test('origin filtering precedes paging and remains independent of parent lineage', async t => {
  const i = index(t)
  for (const origin of ['side', 'subagent', 'rewind', undefined]) {
    await i.replace(snapshot(origin ?? 'fork', [doc(1, 'keyword')], { origin, parent: 'root' }))
  }
  const request = { query: 'keyword', limit: 1, sessionFilters: [{ kind: 'origin', values: [null, 'rewind'] }] }
  const first = await i.query(request)
  assert.deepEqual(first.hits.map(hit => hit.sessionId), ['fork'])
  assert.ok(first.nextCursor)
  await assert.rejects(i.query({ ...request, sessionFilters: [], cursor: first.nextCursor }), code('invalid-cursor'))
  const last = await i.query({ ...request, cursor: first.nextCursor })
  assert.deepEqual(last.hits.map(hit => hit.sessionId), ['rewind'])
  assert.equal(last.nextCursor, undefined)
})

test('filters before picking the strongest session match', async t => {
  const i = index(t)
  await Promise.all([
    i.replace(snapshot('root', [doc(1, 'keyword keyword keyword'), doc(8, 'keyword once', 'assistant/message', 'shadowed')], { live: true })),
    i.replace(snapshot('child', [doc(8, 'keyword'), doc(9, 'keyword', 'assistant/message', 'shadowed')], { cwd: null, parent: 'root', createdAt: 20 })),
  ])
  const result = await i.query({ query: 'keyword', sessionFilters: [
    { kind: 'cwd', values: [null, '/workspace'] }, { kind: 'parent', values: [null] },
    { kind: 'id', values: ['root', 'child'] }, { kind: 'availability', values: ['live'] },
    { kind: 'availability', values: ['persisted'] }, { kind: 'created-at', from: 10, to: 10 },
  ], eventFilters: [
    { kind: 'type', values: ['assistant/message'] }, { kind: 'surface', values: ['shadowed'] },
    { kind: 'seq', from: 8, to: 8 }, { kind: 'time', from: 80, to: 80 },
  ] })
  assert.deepEqual(result.hits.map(hit => [hit.sessionId, hit.seq]), [['root', 8]])
  assert.deepEqual((await i.query({ query: 'keyword', sessionFilters: [{ kind: 'id', values: [] }] })).hits, [])
  assert.deepEqual((await i.query({ query: 'keyword', sessionFilters: [{ kind: 'parent', values: ['root'] }] })).hits.map(hit => hit.sessionId), ['child'])
})

test('explicit prefix matching ranks exact hits first across pages', async t => {
  const i = index(t)
  await Promise.all([
    i.replace(snapshot('a-prefix', [doc(9, 'deploy caféteria caféteria caféteria')])),
    i.replace(snapshot('z-exact', [doc(1, 'deploy café with other longer ordinary text'), doc(10, 'deploy caféteria caféteria')])),
    i.replace(snapshot('earlier-prefix', [doc(11, 'deployment café')])),
    i.replace(snapshot('other-workspace', [doc(12, 'deploy café')], { cwd: '/other' })),
    i.replace(snapshot('shadowed', [doc(13, 'deploy café', 'user/message', 'shadowed')])),
  ])
  const filters = {
    sessionFilters: [{ kind: 'cwd', values: ['/workspace'] }],
    eventFilters: [{ kind: 'surface', values: ['current'] }],
  }
  const request = { ...filters, query: ' deploy CAFE*  ', limit: 1 }
  const first = await i.query(request)
  const second = await i.query({ ...request, cursor: first.nextCursor })
  assert.deepEqual([first, second].map(page => page.hits.map(hit => [hit.sessionId, hit.seq, hit.snippet])), [
    [['z-exact', 1, 'deploy café with other longer ordinary text']],
    [['a-prefix', 9, 'deploy caféteria caféteria caféteria']],
  ])
  assert.equal(second.nextCursor, undefined)
  for (const query of ['deploy CAFE', 'deploy CAFE**', 'deploy CAFE *', 'deploy *CAFE', 'deploy CAFE*!', 'deploy* CAFE']) {
    assert.deepEqual((await i.query({ ...filters, query })).hits.map(hit => hit.sessionId), ['z-exact'], query)
  }
  await assert.rejects(i.query({ ...request, query: 'deploy CAFE', cursor: first.nextCursor }), code('invalid-cursor'))
  await assert.rejects(i.query({ ...request, sessionFilters: [], cursor: first.nextCursor }), code('invalid-cursor'))
  assert.deepEqual((await i.query({ ...request, query: 'deploy ca*' })).hits, [])
  assert.deepEqual((await i.query({ ...request, query: 'deploy cafe cafe', limit: 5 })).hits.map(hit => hit.sessionId), ['z-exact'])
  await i.remove('z-exact')
  await assert.rejects(i.query({ ...request, cursor: first.nextCursor }), code('stale-cursor'))
})

test('queued dirty work never changes the committed read until a transaction commits', async t => {
  const i = index(t)
  const initial = i.query({ query: 'keyword', sessionId: 's' })
  const replace = i.replace(snapshot('s', [doc(1, 'keyword')]))
  const committedEmpty = await initial
  assert.equal(committedEmpty.pending, true)
  assert.deepEqual(committedEmpty.hits, [])
  assert.equal(committedEmpty.session, undefined)
  await replace
  const cold = await i.query({ query: 'keyword', sessionId: 's' })
  assert.notEqual(cold.generation, committedEmpty.generation)
  assert.equal(cold.pending, false)
  assert.equal(cold.hits[0].persisted, true)
  await i.replace(snapshot('s', [doc(16, 'changed live text')], { live: true, persisted: true }))
  assert.equal((await i.query({ query: 'keyword' })).hits.length, 0)
  assert.equal((await i.query({ query: 'changed' })).hits[0].seq, 16)
  assert.equal((await i.query({ query: 'changed' })).hits[0].live, true)
  await i.remove('s')
  assert.deepEqual((await i.query({ query: 'changed' })).hits, [])
  assert.equal((await i.query({ query: 'changed', sessionId: 's' })).session, undefined)
})

test('an unsuccessful transaction leaves the previous snapshot and generation intact', async t => {
  const i = index(t)
  await i.replace(snapshot('s', [doc(1, 'original')]))
  const original = await i.query({ query: 'original' })
  await assert.rejects(i.replace(snapshot('s', [doc(99, 'replacement')], { header: { bad: 1n } })), code('unavailable'))
  assert.deepEqual(await i.query({ query: 'original' }), original)
  assert.deepEqual((await i.query({ query: 'replacement' })).hits, [])
})

test('cursors bind a stable page to the original request and generation', async t => {
  const i = index(t)
  await Promise.all(['a', 'b', 'c'].map(id => i.replace(snapshot(id, [doc(8, 'keyword')]))))
  const request = { query: 'keyword', limit: 1 }
  const a = await i.query(request)
  const b = await i.query({ ...request, cursor: a.nextCursor })
  const c = await i.query({ ...request, cursor: b.nextCursor })
  assert.deepEqual([a, b, c].map(page => page.hits[0].sessionId), ['a', 'b', 'c'])
  assert.equal(c.nextCursor, undefined)
  await assert.rejects(i.query({ ...request, query: 'different', cursor: a.nextCursor }), code('invalid-cursor'))
  await assert.rejects(i.query({ ...request, cursor: `${a.nextCursor}x` }), code('invalid-cursor'))
  await i.remove('c')
  await assert.rejects(i.query({ ...request, cursor: a.nextCursor }), code('stale-cursor'))
})

test('queue bounds, abort, concurrent disposal and private directory ownership', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'search-index-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'unrelated'), '')
  const i = createSessionSearchIndex({ directory })
  const controller = new AbortController()
  const read = i.query({ query: 'keyword', signal: controller.signal })
  controller.abort(new Error('cancelled'))
  await assert.rejects(read, /cancelled/)
  const results = Promise.allSettled(Array.from({ length: 33 }, (_, n) => i.replace(snapshot(String(n), []))))
  const shutdown = i.close()
  assert.equal(i.close(), shutdown)
  const writes = await results
  assert.deepEqual(writes.map(result => result.reason.code), [...Array(32).fill('closed'), 'busy'])
  await shutdown
  assert.deepEqual(await readdir(directory), ['unrelated'])
  await assert.rejects(i.query({ query: 'test' }), code('closed'))

  const missing = createSessionSearchIndex({ directory: join(directory, 'unrelated', 'not-a-directory') })
  await assert.rejects(missing.query({ query: 'test' }), code('unavailable'))
  await missing.close()

  const second = createSessionSearchIndex({ directory })
  t.after(() => second.close())
  await second.replace(snapshot('a', [doc(1, 'some text')]))
  assert.equal((await second.query({ query: 'text' })).hits.length, 1)
  await second.close()
  assert.deepEqual(await readdir(directory), ['unrelated'])
})
