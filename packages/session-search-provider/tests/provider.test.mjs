import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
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
  const store = await ctx.plugin(SessionStore)
  const durable = persistence === undefined ? undefined : await ctx.plugin(persistence)
  const provider = await ctx.plugin(Provider, { reconcileIntervalMs: 150 })
  t.after(async () => { await provider.dispose(); await durable?.dispose(); await store.dispose() })
  return ctx
}

test('live discovery groups by session and indexes only slim documents', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  assert.deepEqual(engine.searchStatus(), { indexing: true })
  const session = ctx.sessions.prepare(SessionId('live'), { meta: { cwd: '/work' } })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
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
  detach()
  await eventually(() => engine.searchSessions(request), result => result.items.length === 0)
})

test('explicit detail types use canonical one-session search and bound cursors', async t => {
  const ctx = await fixture(t)
  const engine = ctx.sessionQuery
  const session = ctx.sessions.create(SessionId('detail'))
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
  const header = { id, createdAt: 1, isSeeded: false, version: 3 }
  const ctx = await fixture(t, FixturePersistence)
  const engine = ctx.sessionQuery
  const request = { query: 'cold' }
  const first = await eventually(() => engine.searchSessions(request), result => result.items.length === 1)
  assert.equal(first.items[0].persisted, true)
  assert.equal(first.items[0].live, false)
  assert.equal(ctx.sessions.get(id), undefined)
  await setTimeout(220)
  assert.equal(reads, 1)
  text = 'cold revised'; revision = '2'
  await eventually(() => engine.searchSessions(request), result => result.items[0]?.bestMatch.snippet === 'cold revised')
  exists = false
  await eventually(() => engine.searchSessions(request), result => result.items.length === 0)
})
