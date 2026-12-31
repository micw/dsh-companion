import test from 'node:test'
import assert from 'node:assert/strict'
import { CompanionSessionDiscovery } from '../lib/index.js'
import remote from '../lib/typert.remote-client.js'

function fixture() {
  const reads = []
  const rows = new Map([['a', []], ['b', []]])
  let listener
  const ctx = {
    invocation: { peer: { principal: { kind: 'owner' } } },
    remoteAccess: { allows: resource => resource.kind === 'global' },
    agents: { list() {
      assert.ok(listener, 'subscribe before reading the baseline')
      return Array.from(rows.keys(), id => ({ id }))
    } },
    jobs: {
      events: { subscribe(filter, fn) {
        assert.deepEqual(filter, { owners: 'all' })
        assert.equal(listener, undefined)
        listener = fn
        return () => {
          assert.equal(listener, fn)
          listener = undefined
        }
      } },
      list(owner) {
        assert.ok(rows.has(owner))
        reads.push(owner)
        return [{ status: 'running' }, ...rows.get(owner)]
      },
    },
  }
  return {
    ctx, reads, rows,
    emit: event => listener(event),
    subscribed: () => Boolean(listener),
    open: (signal = new AbortController().signal) => CompanionSessionDiscovery.prototype.activeJobs.call({ ctx }, signal),
  }
}

test('activeJobs exposes a cancellable zero-argument stream', () => {
  const method = remote.spec.methods['companionSessionDiscovery/activeJobs']
  assert.equal(method.mode, 'stream')
  assert.deepEqual(method.parameters, [])
  assert.deepEqual(method.cancellation, { parameter: 'signal' })
  const frame = [{ sessionId: 'a', count: 1 }]
  assert.deepEqual(method.result.create().parse(frame), frame)
})

test('activeJobs checks owner and global access synchronously at dispatch', () => {
  for (const [kind, allowed] of [[undefined, true], ['guest', true], ['owner', false]]) {
    const f = fixture()
    if (!kind) delete f.ctx.invocation
    else f.ctx.invocation.peer.principal.kind = kind
    f.ctx.remoteAccess.allows = () => allowed
    assert.throws(() => f.open(), /not available to this caller/)
    assert.equal(f.subscribed(), false)
    assert.deepEqual(f.reads, [])
  }
  assert.throws(() => fixture().open(AbortSignal.abort()), { name: 'AbortError' })
})

test('open and reconnect restore only direct active jobs; abort releases even a paused iterator', async () => {
  const f = fixture()
  f.rows.set('a', [
    { owner: 'a', status: 'running', progress: 'private' }, { owner: 'a', status: 'stopping' },
    { owner: 'a', status: 'completed' }, { owner: 'b', status: 'running' },
  ])
  const abort = new AbortController()
  const stream = f.open(abort.signal)
  const invocation = f.ctx.invocation
  delete f.ctx.invocation
  assert.deepEqual((await stream.next()).value, [{ sessionId: 'a', count: 2 }])
  assert.deepEqual(f.reads, ['a', 'b'])
  abort.abort()
  assert.equal(f.subscribed(), false)
  assert.ok((await stream.next()).done)
  f.ctx.invocation = invocation
  f.rows.delete('a')
  f.rows.set('b', [{ owner: 'b', status: 'running' }])
  const restored = f.open()
  assert.deepEqual((await restored.next()).value, [{ sessionId: 'b', count: 1 }])
  await restored.return()
  assert.equal(f.subscribed(), false)
})

test('coalesces lifecycle bursts into sparse replacements without progress, output or duplicate frames', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture()
  const stream = f.open()
  assert.deepEqual((await stream.next()).value, [])
  const pending = stream.next()
  const job = { owner: 'a', status: 'running' }
  f.emit({ type: 'progress', job })
  f.emit({ type: 'output', owner: 'a' })
  f.emit({ type: 'registered', job: { status: 'running' } })
  t.mock.timers.tick(500)
  await Promise.resolve()
  assert.deepEqual(f.reads, ['a', 'b'])
  f.rows.set('a', [job])
  for (let i = 0; i < 1000; i++) f.emit({ type: 'registered', job })
  t.mock.timers.tick(99)
  await Promise.resolve()
  assert.deepEqual(f.reads, ['a', 'b'])
  t.mock.timers.tick(1)
  assert.deepEqual((await pending).value, [{ sessionId: 'a', count: 1 }])
  assert.deepEqual(f.reads, ['a', 'b', 'a'])

  // Commit while paused at yield, then change another owner after a no-op batch.
  job.status = 'stopping'
  f.emit({ type: 'stopping', job })
  const next = stream.next()
  t.mock.timers.tick(100)
  await Promise.resolve()
  const other = { owner: 'b', status: 'running' }
  f.rows.set('b', [other])
  f.emit({ type: 'registered', job: other })
  t.mock.timers.tick(100)
  assert.deepEqual((await next).value, [{ sessionId: 'a', count: 1 }, { sessionId: 'b', count: 1 }])
  job.status = 'completed'
  f.rows.set('b', [])
  f.emit({ type: 'settled', job })
  f.emit({ type: 'removed', job: other })
  const cleared = stream.next()
  t.mock.timers.tick(100)
  assert.deepEqual((await cleared).value, [])
  await stream.return()
})

test('abort during idle or batching and registry failures unsubscribe', async () => {
  for (const batching of [false, true]) {
    const f = fixture()
    const abort = new AbortController()
    const stream = f.open(abort.signal)
    await stream.next()
    const pending = stream.next()
    if (batching) f.emit({ type: 'registered', job: { owner: 'a' } })
    abort.abort()
    assert.ok((await pending).done)
    assert.equal(f.subscribed(), false)
    assert.deepEqual(f.reads, ['a', 'b'])
  }
  const f = fixture()
  f.ctx.jobs.list = () => { throw new Error('registry unavailable') }
  await assert.rejects(f.open().next(), /registry unavailable/)
  assert.equal(f.subscribed(), false)
})
