import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import Provider from '../lib/index.js'

async function eventually(read, accept) {
  const end = Date.now() + 4000
  do {
    const result = await read()
    if (accept(result)) return result
    await setTimeout(20)
  } while (Date.now() < end)
  assert.fail('Index state did not converge')
}

const message = (text, source = { kind: 'user' }) => createUserMessage({ source, content: [{ type: 'text', text }] })

async function fixture(t, persistence) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  if (persistence !== undefined) await ctx.plugin(persistence)
  await ctx.plugin(Provider, { reconcileIntervalMs: 150 })
  return ctx
}

test('live discovery groups by session and indexes only slim documents', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  assert.deepEqual(engine.searchStatus(), { indexing: true })
  let session
  const owner = await ctx.inject(['sessions', 'sessionData'], async child => {
    session = await createLiveSession(child, { id: SessionId('live'), meta: { cwd: '/work' } })
  })
  session.append('user/message', message('first visible phrase'), { surfaceOp: 'append' })
  session.append('user/message', message('injected secret', { kind: 'fixture-injection' }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 1,
    message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [
      { type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'second visible phrase' },
    ] }),
  }, { surfaceOp: 'append' })
  const request = { query: 'visible phrase', sessionFilters: [{ kind: 'cwd', values: ['/work'] }] }
  const result = await eventually(() => engine.searchSessions(request), result => result.items.length === 1)
  assert.deepEqual(result.items[0].header, session.header)
  assert.equal(result.items[0].live, true)
  const prefix = { ...request, query: 'visible phr*' }
  const grouped = await engine.searchSessions(prefix)
  assert.deepEqual(grouped.items.map(item => item.header), [session.header])
  assert.match(grouped.items[0].bestMatch.snippet, /visible phrase/)
  assert.equal((await engine.searchEvents({ query: prefix.query, sessionId: session.id })).items.length, 2)
  assert.deepEqual((await engine.searchSessions({ ...request, query: 'visible phr' })).items, [])
  assert.deepEqual((await engine.searchEvents({ query: 'visible phr', sessionId: session.id })).items, [])
  assert.deepEqual((await engine.searchSessions({ ...request, query: 'private thought' })).items, [])
  assert.deepEqual((await engine.searchSessions({ ...request, query: 'injected secret' })).items, [])
  assert.deepEqual((await engine.searchSessions({ ...request, sessionFilters: [{ kind: 'cwd', values: ['/other'] }] })).items, [])
  await owner.dispose()
  await eventually(() => engine.searchSessions(request), result => result.items.length === 0)
})

test('sidebar filters hidden origins before limiting without narrowing research', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  for (const origin of ['rewind', 'side', 'subagent']) {
    const session = await createLiveSession(ctx, {
      id: SessionId(origin), meta: { origin, parentSession: SessionId('parent') },
    })
    session.append('user/message', message('shared phrase'), { surfaceOp: 'append' })
  }
  const request = { query: 'shared phrase' }
  const all = await eventually(() => engine.searchSessions(request), page => page.items.length === 3)
  assert.deepEqual(all.items.map(item => item.header.origin).sort(), ['rewind', 'side', 'subagent'])
  const sidebar = await engine.searchSessions({ ...request, sidebarOnly: true, limit: 1 })
  assert.deepEqual(sidebar.items.map(item => item.header.origin), ['rewind'])
  assert.equal(sidebar.nextCursor, undefined)
})

test('explicit detail types use canonical one-session search and bound cursors', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  const session = await createLiveSession(ctx, { id: SessionId('detail') })
  for (let i = 0; i < 2; i++) session.append('tool/call', { turn: 1, step: 1, callId: `test${i}`, name: 'fixture', arguments: 'detail marker' })
  const request = { sessionId: session.id, query: 'detail marker', filters: [{ kind: 'type', values: ['tool/call'] }], limit: 1 }
  const first = await engine.searchEvents(request)
  assert.deepEqual(first.session, session.header)
  assert.equal(first.items[0].type, 'tool/call')
  assert.equal(first.items[0].surface, 'log-only')
  assert.deepEqual((await engine.searchEvents({ ...request, query: 'detail mar*' })).items, [])
  assert.ok(first.nextCursor)
  const second = await engine.searchEvents({ ...request, cursor: first.nextCursor })
  assert.notEqual(second.items[0].seq, first.items[0].seq)
  await assert.rejects(engine.searchEvents({ ...request, cursor: first.nextCursor, query: 'other' }), { code: 'SESSION_QUERY_INVALID_CURSOR' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'extra', name: 'fixture', arguments: 'detail marker' })
  await assert.rejects(engine.searchEvents({ ...request, cursor: first.nextCursor }), { code: 'SESSION_QUERY_STALE_CURSOR' })
  await assert.rejects(engine.searchEvents(request, { signal: AbortSignal.abort() }), { code: 'SESSION_QUERY_ABORTED' })
  assert.deepEqual((await engine.searchSessions({ query: 'detail marker' })).items, [])
})

test('cold startup and revision changes reconcile without opening sessions', async t => {
  const id = SessionId('cold')
  let text = 'cold original'
  let revision = '1'
  let exists = true
  let reads = 0
  class FixturePersistence extends SessionPersistence {
    constructor(ctx) { super(ctx) }
    async list() { return exists ? [{ header, revision }] : [] }
    async stat() { return exists ? { header, revision } : undefined }
    async open() {
      return { header, inheritedEventCount: 0, close: async () => {}, read: async () => {
        reads++
        return { events: [{ type: 'user/message', seq: 0, time: 1, data: message(text), surfaceOp: 'append' }], eventState: 'owned' }
      } }
    }
  }
  const header = buildSessionHeader(id, { createdAt: 1, origin: 'rewind', parentSession: SessionId('archived') })
  const ctx = await fixture(t, FixturePersistence)
  const engine = ctx.sessionQuery
  const request = { query: 'cold' }
  const first = await eventually(() => engine.searchSessions(request), result => result.items.length === 1)
  assert.equal(first.items[0].persisted, true)
  assert.equal(first.items[0].live, false)
  const sidebar = await engine.searchSessions({ ...request, sidebarOnly: true })
  assert.deepEqual(sidebar.items.map(item => item.header), [header])
  assert.equal(ctx.sessions.get(id), undefined)
  await setTimeout(220)
  assert.equal(reads, 1)
  text = 'cold revised'; revision = '2'
  await eventually(() => engine.searchSessions(request), result => result.items[0]?.bestMatch.snippet === 'cold revised')
  exists = false
  await eventually(() => engine.searchSessions(request), result => result.items.length === 0)
})

test('outline shows only recorded title revisions and invalidates changed pages', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  const session = await createLiveSession(ctx, { id: SessionId('outline') })
  session.append('user/message', message('Outline prompt'), { surfaceOp: 'append' })
  session.append('assistant/message', {
    stream: [], turn: 1, step: 1,
    message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [
      { type: 'text', text: 'x'.repeat(33_000) + '\n\n## **After** cap\n\n```\n# Hidden\n```' },
      { type: 'reasoning', text: '# Private' },
      { type: 'text', text: 'Setext\n======' },
    ] }),
  }, { surfaceOp: 'append' })
  const title = text => session.append('session/title', { title: text, source: { kind: 'user' }, messageSeqs: [] })
  title('First title')
  title('Second title')
  const request = { sessionId: session.id, limit: 1 }
  const read = options => engine.readOutline(options, new AbortController().signal)
  assert.equal((await read(request)).status, 'indexing')
  const first = await eventually(() => read(request), page => page.status === 'ready')
  assert.deepEqual(first.entries.map(e => [e.depth, e.text]), [[0, 'First title']])
  assert.ok(first.nextCursor)
  const second = await read({ ...request, cursor: first.nextCursor, limit: 100 })
  assert.deepEqual(second.entries.map(e => [e.ordinal, e.depth, e.text]), [[0, 0, 'Second title']])
  assert.equal(second.nextCursor, undefined)
  title('Third title')
  assert.equal((await read({ ...request, cursor: first.nextCursor })).status, 'indexing')
  await eventually(() => read(request), page => page.status === 'ready')
  assert.deepEqual(await read({ ...request, cursor: first.nextCursor }), { status: 'indexing', entries: [] })
})
