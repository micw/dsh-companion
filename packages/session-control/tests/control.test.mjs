import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import * as plugin from '../lib/index.js'

const name = 'session_send_message'
const args = { session_id: 'target', message: 'Please review.' }
const grant = { from: '/work', to: '/away' }

function agent(id, cwd) {
  return { id, session: { id, header: { id, cwd } } }
}

// Real Cordis scopes, RC4 tool pipeline and RC4 session-control definition.
// Only the surrounding host services and the tool root are fixture-owned.
async function fixture(t, grants = []) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('systemPrompt', { tools() {} })
  await ctx.plugin(Tools)
  let entries
  ctx.tools.setRoot({
    include(source) { entries = source; return () => {} },
    getAll(scope) { return entries.getAll(scope) },
    get(tool, scope) { return entries.get(tool, scope) },
  })
  const sender = agent('sender', '/work')
  const target = agent('target', '/work')
  const f = {
    ctx, sender, target, archives: [], asks: [], deliveries: [], activations: [],
    record: { header: target.session.header, live: false, persisted: true },
    answer: () => 'allowed-once',
    resolve: () => ({ agent: target }),
  }
  target.steer = message => f.deliveries.push(message)
  ctx.provide('workspaceRegistry', { archivedSessionIds: f.archives })
  ctx.provide('sessionQuery', { async filterSessions(filters) {
    return filters[0].values[0] === target.id && f.record ? [structuredClone(f.record)] : []
  } })
  ctx.provide('approval', { async request(request) { f.asks.push(request); return f.answer() } })
  ctx.provide('sessionController', { async resolveAgent(id) { f.activations.push(id); return f.resolve() } })
  f.fiber = ctx.plugin(plugin, { crossWorkspaceGrants: grants })
  await f.fiber.await()
  f.send = async (input = args, caller = sender, signal = new AbortController().signal) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', name, id: 'call', arguments: JSON.stringify(input) }],
      signal, ...(caller ? { agent: caller } : {}),
    })
    return batch.results[0].result
  }
  return f
}

test('live and restored ordinary sessions use upstream relay attribution and acceptance receipts', async t => {
  const f = await fixture(t)
  for (const live of [false, true]) {
    f.record.live = live
    f.target.session.header.origin = live ? 'rewind' : undefined
    f.sender.session.header.parentSession = 'historical-fork'
    const result = await f.send()
    const message = f.deliveries.at(-1)
    assert.deepEqual(result.value, { message_id: message.id })
    assert.deepEqual(message.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'sender' })
    assert.equal(message.content[1].text, args.message)
  }
  assert.deepEqual(f.asks, [])
  assert.deepEqual(f.activations, ['target', 'target'])
})

test('self, hidden, subagent, missing, invalid and ungranted sessions never activate', async t => {
  const f = await fixture(t)
  for (const input of [{ ...args, session_id: 'sender' }, { ...args, session_id: 'unknown' }, { ...args, message: ' ' }]) {
    assert.equal((await f.send(input)).isError, true)
  }
  assert.equal((await f.send(args, null)).isError, true)
  for (const party of [f.target, f.sender]) {
    const header = party.session.header
    const original = { ...header }
    for (const changes of [{ origin: 'subagent' }, { origin: 'side' }, { delegationDepth: 1 }, { cwd: undefined }, { cwd: '/work/nested' }]) {
      Object.assign(header, changes)
      assert.equal((await f.send()).isError, true)
      delete header.origin
      delete header.delegationDepth
      Object.assign(header, original)
    }
    f.archives.push(party.id)
    assert.equal((await f.send()).isError, true)
    f.archives.pop()
  }
  f.record = undefined
  assert.equal((await f.send()).isError, true)
  assert.deepEqual(f.activations, [])
  assert.deepEqual(f.asks, [])
})

test('cross-workspace grants are directional and each call requires a fresh DSH allowed-once', async t => {
  const f = await fixture(t, [grant])
  f.sender.session.header.cwd = grant.to
  assert.equal((await f.send()).isError, true)
  assert.deepEqual(f.asks, [])
  f.sender.session.header.cwd = grant.from
  f.target.session.header.cwd = grant.to
  for (const answer of ['unavailable', 'rejected', 'cancelled', undefined, 'allow']) {
    f.answer = () => answer
    assert.equal((await f.send()).isError, true)
  }
  assert.deepEqual(f.activations, [])
  f.answer = () => 'allowed-once'
  assert.ok((await f.send()).value.message_id)
  assert.equal(f.asks.length, 6)
  assert.equal(f.asks[0].agent, f.sender)
  assert.equal(f.asks[0].toolName, name)
  assert.equal(f.asks[0].callId, 'call')
  assert.deepEqual(f.activations, ['target'])
})

test('guard rejects skipped policy and an outer listener overriding a declined approval', async t => {
  const f = await fixture(t, [grant])
  f.target.session.header.cwd = grant.to
  f.answer = () => 'unavailable'
  const off = f.ctx.on('tools/pre-execute', async (_exec, next) => { await next(); return { kind: 'allow' } }, { prepend: true })
  assert.equal((await f.send()).isError, true)
  off()
  f.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  assert.equal((await f.send()).isError, true)
  assert.equal(f.asks.length, 1)
  assert.deepEqual(f.activations, [])
})

test('approval-time target change and cancellation deny before activation', async t => {
  const f = await fixture(t, [grant])
  f.target.session.header.cwd = grant.to
  f.answer = () => { f.target.session.header.cwd = '/other'; return 'allowed-once' }
  assert.equal((await f.send()).isError, true)
  const controller = new AbortController()
  f.target.session.header.cwd = grant.to
  f.answer = () => { controller.abort(); return 'allowed-once' }
  assert.equal((await f.send(args, f.sender, controller.signal)).isError, true)
  assert.deepEqual(f.activations, [])
})

test('an unexpected restored identity cannot receive the message', async t => {
  const f = await fixture(t)
  f.resolve = () => { f.target.session.header.cwd = '/other'; return { agent: f.target } }
  assert.equal((await f.send()).isError, true)
  assert.deepEqual(f.activations, ['target'])
  assert.deepEqual(f.deliveries, [])
})

test('no unrestricted definition on bypass or after plugin withdrawal', async t => {
  const f = await fixture(t)
  assert.equal(f.ctx.tools.getAll().length, 1)
  const entry = f.ctx.tools.get(name)
  await assert.rejects(entry.execute(args, { agent: f.sender, arguments: args, signal: new AbortController().signal }))
  await f.fiber.dispose()
  assert.equal(f.ctx.tools.get(name), undefined)
  assert.throws(() => plugin.apply(f.ctx, { crossWorkspaceGrants: [{ from: '*', to: '/away' }] }))
  assert.equal(f.ctx.tools.get(name), undefined)
  assert.deepEqual(f.activations, [])
})

test('honors other tools policies and keeps metadata errors out of the model result', async t => {
  const f = await fixture(t)
  const off = f.ctx.tools.guard(() => 'restricted')
  assert.equal((await f.send()).isError, true)
  off()
  const stop = f.ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'denied' }))
  assert.equal((await f.send()).isError, true)
  stop()
  f.ctx.sessionQuery.filterSessions = async () => { throw new Error('confidential diagnostic') }
  const result = await f.send()
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /confidential/)
  assert.deepEqual(f.activations, [])
})
