import test from 'node:test'
import assert from 'node:assert/strict'
import { CompanionSessionDiscovery } from '../lib/index.js'

const hit = (id, cwd, type, surface) => ({
  header: { id, cwd }, bestMatch: { sessionId: id, seq: 4, time: 1, type, surface, snippet: 'Old title' },
})

function fixture(kind, allowed = true) {
  const calls = []
  const ctx = {
    invocation: kind === undefined ? undefined : { peer: { principal: { kind } } },
    remoteAccess: { allows: resource => allowed && resource.kind === 'global' },
    sessionQuery: {
      searchStatus: () => ({ indexing: calls.length === 0 }),
      async searchSessions(request, { signal }) {
        calls.push({ request, signal })
        return { items: [hit('a', '/work', 'session/title', 'log-only'),
          hit('b', '/other', 'session/title', 'log-only'), hit('c', '/work', 'assistant/message', 'shadowed')], nextCursor: 'next' }
      },
    },
  }
  return { calls, ctx, search: (request, signal = new AbortController().signal) =>
    CompanionSessionDiscovery.prototype.search.call({ ctx }, request, signal) }
}

test('denial stops before searching or reading index freshness', async () => {
  for (const [kind, allowed] of [[undefined, true], ['guest', true], ['owner', false]]) {
    const f = fixture(kind, allowed)
    f.ctx.sessionQuery.searchStatus = () => assert.fail('unauthorized freshness read')
    await assert.rejects(f.search({ query: 'title' }), /not available to this caller/)
    assert.equal(f.calls.length, 0)
  }
})

test('discovery does not fall back to the default query provider', async () => {
  const f = fixture('owner')
  delete f.ctx.sessionQuery.searchStatus
  await assert.rejects(f.search({ query: 'title' }), /search index is unavailable/)
  assert.equal(f.calls.length, 0)
})

test('discovery scopes before ranking and reports index freshness from dispatch', async () => {
  const f = fixture('owner')
  const signal = new AbortController().signal
  const page = await f.search({ query: ' tit* ', workspace: ['/work'] }, signal)
  assert.deepEqual(f.calls[0].request.sessionFilters, [{ kind: 'cwd', values: ['/work'] }])
  assert.equal(f.calls[0].request.sidebarOnly, true)
  assert.equal(f.calls[0].request.query, 'tit*')
  assert.equal(f.calls[0].signal, signal)
  assert.deepEqual(page, { items: [{ sessionId: 'a', seq: 4, time: 1, type: 'session/title', snippet: 'Old title', cwd: '/work' }], hasMore: true, indexing: true })
  await assert.rejects(f.search({ query: 'x'.repeat(501) }), /Invalid session discovery request/)
  assert.equal(f.calls.length, 1)
})

test('sidebar suppresses side and subagent hits but keeps rewinds and ordinary forks', async () => {
  const f = fixture('owner')
  f.ctx.sessionQuery.searchSessions = async request => {
    assert.equal(request.sidebarOnly, true)
    const items = ['side', 'subagent', 'rewind', undefined].map(origin => {
      const item = hit(origin ?? 'fork', '/work', 'user/message', 'current')
      return { ...item, header: { ...item.header, parentSession: 'parent', origin } }
    })
    return { items }
  }
  const page = await f.search({ query: 'title' })
  assert.deepEqual(page.items.map(item => item.sessionId), ['rewind', 'fork'])
})

test('outline enforces owner and bounds before reading the optional provider', async () => {
  const signal = new AbortController().signal
  const invoke = (f, request) => CompanionSessionDiscovery.prototype.outline.call({ ctx: f.ctx }, request, signal)
  const request = { sessionId: 'session', limit: 100, cursor: 'next' }
  for (const [kind, allowed] of [[undefined, true], ['guest', true], ['owner', false]]) {
    const f = fixture(kind, allowed)
    f.ctx.sessionQuery.readOutline = () => assert.fail('unauthorized outline read')
    await assert.rejects(invoke(f, request), /not available to this caller/)
  }
  const f = fixture('owner')
  assert.deepEqual(await invoke(f, request), { status: 'unavailable', entries: [] })
  const ready = { status: 'ready', entries: [{ kind: 'fork', seq: 7 }], inheritedThrough: 6 }
  f.ctx.sessionQuery.readOutline = (value, abort) => {
    assert.deepEqual(value, request)
    assert.equal(abort, signal)
    return ready
  }
  await assert.rejects(invoke(f, { ...request, limit: 101 }), /Invalid session outline request/)
  assert.deepEqual(await invoke(f, request), ready)
})
