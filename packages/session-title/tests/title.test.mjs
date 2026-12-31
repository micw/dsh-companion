import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import CompanionSessionTitle from '../lib/index.js'
import remote from '../lib/typert.remote-client.js'
// Exercise DSH's actual durable selection fold, not a Companion-owned substitute.
import AgentRegistry, { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'

const selectionHandles = new WeakMap()
const selectionOf = (ctx, session) => selectionHandles.get(ctx).stateOf(session)

test('generated Remote descriptor validates arguments, title, and cancellation', () => {
  assert.equal(remote.package, '@dsh-companion/session-title')
  assert.equal(remote.descriptors.length, 2)
  const descriptor = remote.descriptors.find(item => item.method === 'refreshTitle')
  assert.equal(`${descriptor.namespace}/${descriptor.method}`, 'companionSessionTitle/refreshTitle')
  assert.deepEqual(descriptor.cancellation, { parameter: 'signal' })
  assert.equal(descriptor.parameters[0].codec.create().safeParse('session-1').success, true)
  assert.equal(descriptor.parameters[0].codec.create().safeParse(3).success, false)
  assert.equal(descriptor.result.create().safeParse('Fresh title').success, true)
  assert.equal(descriptor.result.create().safeParse(undefined).success, true)
  assert.equal(descriptor.result.create().safeParse(3).success, false)
  const prepare = remote.descriptors.find(item => item.method === 'prepareForkTitle')
  assert.deepEqual(prepare.cancellation, { parameter: 'signal' })
  assert.equal(prepare.result.create().safeParse(undefined).success, true)
})

const config = { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 40 }

async function fixture() {
  const ctx = new Context()
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(MemorySessionDataService).await()
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(AgentRegistry).await()
  selectionHandles.set(ctx, await ctx.sessionProjections.register(modelSelectionProjectionDefinition))
  await ctx.plugin(SessionTitleService, config).await()
  await ctx.plugin(CompanionSessionTitle).await()
  return ctx
}

test('refresh delegates the exact live session and returns DSH title', async () => {
  const ctx = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('session-1') })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: 'message-1', role: 'user',
    content: [{ type: 'text', text: 'The original prompt title' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  ctx.sessionTitle.rename(session, 'Pinned custom title')
  const signal = new AbortController().signal
  const title = await ctx.companionSessionTitle.refreshTitle('session-1', signal)
  assert.equal(title, 'The original prompt title')
  assert.equal(ctx.sessionTitle.get(session).title, title)
  assert.notEqual(ctx.sessionTitle.get(session).source.kind, 'user')
  await assert.rejects(ctx.companionSessionTitle.refreshTitle('missing', signal), /not live/u)
  assert.equal(await ctx.companionSessionTitle.refreshTitle('session-1', signal), title)
  await ctx.fiber.dispose()
})

test('rejects invalid identifiers and aborted calls without mutating title', async () => {
  const ctx = await fixture()
  const session = await createLiveSession(ctx, { id: SessionId('session-1') })
  ctx.sessionTitle.rename(session, 'Pinned custom title')
  const controller = new AbortController()
  for (const value of ['', ' session', 'session ']) {
    await assert.rejects(ctx.companionSessionTitle.refreshTitle(value, controller.signal), /canonical session id/u)
  }
  controller.abort(new Error('cancelled'))
  await assert.rejects(ctx.companionSessionTitle.refreshTitle('session-1', controller.signal), /cancelled/u)
  assert.equal(ctx.sessionTitle.get(session).title, 'Pinned custom title')
  await ctx.fiber.dispose()
})

test('prepares an inherited user title without changing the source title', async () => {
  const ctx = await fixture()
  const source = await createLiveSession(ctx, { id: SessionId('source') })
  source.append('turn/start', { turn: 1 })
  source.append('user/message', {
    id: 'message-1', role: 'user',
    content: [{ type: 'text', text: 'The original prompt title' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  ctx.sessionTitle.rename(source, 'Pinned custom title')
  const end = source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const seed = buildForkSeed(source.snapshotEvents(), end.seq)
  const child = await createLiveSession(ctx, {
    id: SessionId('child'), seed, meta: { isSeeded: true }, inheritedEventCount: SessionLogOffset(end.seq + 1),
  })
  const signal = new AbortController().signal
  assert.equal(ctx.sessionTitle.get(child).source.kind, 'user')
  await ctx.companionSessionTitle.prepareForkTitle('child', signal)
  assert.notEqual(ctx.sessionTitle.get(child).source.kind, 'user')
  assert.equal(ctx.sessionTitle.get(source).title, 'Pinned custom title')
  const seq = child.seq
  await ctx.companionSessionTitle.prepareForkTitle('child', signal)
  assert.equal(child.seq, seq)
  await assert.rejects(ctx.companionSessionTitle.prepareForkTitle('source', signal), /ordinary fork/u)
  await ctx.fiber.dispose()
})

for (const restored of [false, true]) {
  test(`explicit refresh uses pending model selection without a new prompt (restored: ${restored})`, async () => {
    const original = await fixture()
    const source = await createLiveSession(original, { id: SessionId('selected-route') })
    source.append('turn/start', { turn: 1 })
    source.append('user/message', {
      id: 'restore-route-message', role: 'user',
      content: [{ type: 'text', text: 'Refresh this old conversation title' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    source.append('request/header', { header: { config: { provider: 'old-provider', model: 'old-model' } }, reason: 'initial' })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    source.append('model/selection', { provider: 'selected-provider', model: 'selected-model', reasoningEffort: 'high' })
    const events = source.snapshotEvents()
    const ctx = restored ? await fixture() : original
    const session = restored ? await createLiveSession(ctx, { id: source.id, seed: events, meta: source.header }) : source
    const before = selectionOf(ctx, session)
    const requestCount = session.snapshotEvents().filter(event => event.type === 'request/header').length
    const seen = []
    ctx.sessionTitle.register({
      id: 'route-test', automatic: 'first-prompt',
      async generate(request) {
        seen.push(request.route)
        return { title: 'Selected model title', messageSeqs: request.messages.map(message => message.seq), model: request.route }
      },
    })
    try {
      assert.equal(await ctx.companionSessionTitle.refreshTitle(session.id, new AbortController().signal), 'Selected model title')
      assert.deepEqual(seen, [{ provider: 'selected-provider', model: 'selected-model' }])
      assert.deepEqual(selectionOf(ctx, session), before)
      assert.equal(session.snapshotEvents().filter(event => event.type === 'request/header').length, requestCount)
      assert.deepEqual(session.requestHeader().config, { provider: 'old-provider', model: 'old-model' })
    } finally {
      await ctx.fiber.dispose()
      if (restored) await original.fiber.dispose()
    }
  })
}

test('a later mismatching request header does not consume pending intent after restore', async () => {
  const original = await fixture()
  const restored = await fixture()
  try {
    const source = await createLiveSession(original, { id: SessionId('in-flight-route') })
    source.append('user/message', {
      id: 'in-flight-prompt', role: 'user',
      content: [{ type: 'text', text: 'An existing conversation' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    source.append('model/selection', { provider: 'selected-provider', model: 'selected-model' })
    source.append('request/header', { header: { config: { provider: 'in-flight-provider', model: 'in-flight-model' } }, reason: 'initial' })
    const session = await createLiveSession(restored, { id: source.id, seed: source.snapshotEvents(), meta: source.header })
    let route
    restored.sessionTitle.register({ id: 'in-flight-test', automatic: 'first-prompt', async generate(request) {
      route = request.route
      return { title: 'Pending intent title', messageSeqs: request.messages.map(message => message.seq) }
    } })
    const before = selectionOf(restored, session)
    await restored.companionSessionTitle.refreshTitle(session.id, new AbortController().signal)
    assert.deepEqual(route, { provider: 'selected-provider', model: 'selected-model' })
    assert.deepEqual(selectionOf(restored, session), before)
    assert.deepEqual(before.pending, route)
    assert.deepEqual(before.lastUsed, { provider: 'in-flight-provider', model: 'in-flight-model' })
  } finally {
    await restored.fiber.dispose()
    await original.fiber.dispose()
  }
})

test('selection without a request header supplies the explicit title route', async () => {
  const ctx = await fixture()
  try {
    const session = await createLiveSession(ctx, { id: SessionId('selected-no-header') })
    session.append('user/message', {
      id: 'message-1', role: 'user',
      content: [{ type: 'text', text: 'Imported prompt without a request header' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('model/selection', { provider: 'selected-provider', model: 'selected-model' })
    let route
    ctx.sessionTitle.register({ id: 'no-header-test', automatic: 'first-prompt', async generate(request) {
      route = request.route
      return { title: 'Selected title', messageSeqs: request.messages.map(message => message.seq) }
    } })
    await ctx.companionSessionTitle.refreshTitle(session.id, new AbortController().signal)
    assert.deepEqual(route, { provider: 'selected-provider', model: 'selected-model' })
    assert.equal(session.requestHeader(), undefined)
  } finally { await ctx.fiber.dispose() }
})

test('refresh retains the last-used model when there is no pending selection', async () => {
  const ctx = await fixture()
  try {
    const session = await createLiveSession(ctx, { id: SessionId('last-used-route') })
    session.append('user/message', {
      id: 'message-1', role: 'user',
      content: [{ type: 'text', text: 'Existing conversation' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('request/header', { header: { config: { provider: 'last-provider', model: 'last-model' } }, reason: 'initial' })
    let route
    ctx.sessionTitle.register({ id: 'last-used-test', automatic: 'first-prompt', async generate(request) {
      route = request.route
      return { title: 'Existing route title', messageSeqs: request.messages.map(message => message.seq) }
    } })
    await ctx.companionSessionTitle.refreshTitle(session.id, new AbortController().signal)
    assert.deepEqual(route, { provider: 'last-provider', model: 'last-model' })
  } finally { await ctx.fiber.dispose() }
})

test('title reader shares the canonical projection and releases only its own registration on reload', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(MemorySessionDataService).await()
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(AgentRegistry).await()
  const owner = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  await ctx.plugin(SessionTitleService, config).await()
  const first = ctx.plugin(CompanionSessionTitle)
  await first.await()
  try {
    const session = await createLiveSession(ctx, { id: SessionId('shared-projection') })
    session.append('model/selection', { provider: 'selected-provider', model: 'selected-model' })
    const before = owner.stateOf(session)
    await first.dispose()
    assert.equal(owner.stateOf(session), before)
    const replacement = ctx.plugin(CompanionSessionTitle)
    await replacement.await()
    assert.equal(owner.stateOf(session), before)
    await replacement.dispose()
    assert.equal(owner.stateOf(session), before)
    await owner.dispose()
    assert.equal(ctx.sessionProjections.snapshot(session).values.modelSelection, undefined)
  } finally { await ctx.fiber.dispose() }
})
