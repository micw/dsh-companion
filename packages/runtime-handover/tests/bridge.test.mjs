import assert from 'node:assert/strict'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HandoverBridge } from '../lib/bridge.js'
import { TYPERT as metadata } from '../lib/typert.host.js'

const txId = 'e4f32e89-887a-4387-a298-e4ba4cd274f0'
const checkpoints = [
  { sessionId: 'first', seq: 4, turnEndSeq: 3, nonce: 'a' },
  { sessionId: 'second', seq: 8, turnEndSeq: 7, nonce: 'b' },
]

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-handover-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const activeRecord = join(root, 'active.json')
  const sourceDirectory = join(root, 'src')
  const targetDirectory = join(root, 'dst')
  const request = { transactionId: txId, sourceDeploymentId: 'source', targetDeploymentId: 'candidate', targetDirectory }
  const txDir = join(root, txId)
  const versioned = { formatVersion: 1, protocolVersion: 1, ...request }
  const write = async (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 })
  await mkdir(txDir, { mode: 0o700 })
  await write(join(txDir, 'intent.json'), versioned)
  const core = {
    begin: () => ({ checkpoints: Promise.resolve(checkpoints), release: () => events.push('released') }),
    resume: async checkpoint => {
      events.push(checkpoint.sessionId)
      if (checkpoint.sessionId === options.fail) throw new Error('Interrupted after admission')
    },
    ...options.core,
  }
  const events = []
  const sourceEnv = { root, deploymentId: 'source', directory: sourceDirectory, activeRecord }
  const targetEnv = { root, deploymentId: 'candidate', directory: targetDirectory, activeRecord, startupTransactionId: txId }
  const targetCore = { begin: core.begin, commit: async run => {
    const pending = []
    await run(async checkpoint => { await core.resume(checkpoint); pending.push(checkpoint.sessionId) })
    await access(join(txDir, 'admitted.json'))
    events.push('opened', ...pending.map(id => `wake:${id}`))
    if (options.failAfterWake) throw new Error('Interrupted after wake')
    if (options.changeActiveAfterWake) await write(activeRecord, { formatVersion: 1, directory: sourceDirectory })
  } }
  return { request, events, txDir, source: new HandoverBridge(sourceEnv, core), target: new HandoverBridge(targetEnv, targetCore),
    restartTarget: () => new HandoverBridge(targetEnv, targetCore),
    wrongTransactionTarget: new HandoverBridge({ ...targetEnv, startupTransactionId: 'ffffffff-ffff-4fff-afff-ffffffffffff' }, targetCore),
    stop: () => write(join(txDir, 'source-stopped.json'), versioned),
    publish: (directory = targetDirectory) => write(activeRecord, { formatVersion: 1, directory }) }
}

test('commit waits for exact candidate publication and independent source-stop attestation', async t => {
  const f = await fixture(t)
  assert.equal((await f.source.run('prepare', f.request)).checkpointCount, 2)
  assert.equal((await f.source.run('prepare', f.request)).state, 'prepared')
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  await f.stop()
  await f.publish('/unrelated')
  await assert.rejects(f.target.run('commit', f.request))
  assert.deepEqual(f.events, [])
  await f.publish()
  await assert.rejects(f.wrongTransactionTarget.run('commit', f.request))
  assert.deepEqual(f.events, [])
  assert.equal((await f.target.run('commit', f.request)).state, 'committed')
  assert.equal((await f.target.run('commit', f.request)).state, 'committed')
  await assert.rejects(f.restartTarget().run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second', 'opened', 'wake:first', 'wake:second'])
})

test('prepare and abort are source-only and abort releases once', async t => {
  const f = await fixture(t)
  await assert.rejects(f.target.run('prepare', f.request))
  await assert.rejects(f.source.run('prepare', { ...f.request, targetDirectory: '/other' }))
  await f.source.run('prepare', f.request)
  await assert.rejects(f.target.run('abort', f.request))
  assert.equal((await f.source.run('abort', f.request)).state, 'aborted')
  assert.equal((await f.source.run('abort', f.request)).state, 'aborted')
  await f.stop()
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  assert.deepEqual(f.events, ['released'])
})

test('partial resume cannot publish completion or be retried even after restart', async t => {
  const f = await fixture(t, { fail: 'second' })
  await f.source.run('prepare', f.request)
  await f.stop()
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  const restarted = f.restartTarget()
  assert.equal((await restarted.run('status', f.request)).state, 'committing')
  await assert.rejects(restarted.run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second'])
})

test('failure after wake leaves durable admission but does not permit another wake', async t => {
  const f = await fixture(t, { failAfterWake: true })
  await f.source.run('prepare', f.request)
  await f.stop()
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  await access(join(f.txDir, 'admitted.json'))
  await assert.rejects(access(join(f.txDir, 'committed.json')), { code: 'ENOENT' })
  const restarted = f.restartTarget()
  assert.equal((await restarted.run('status', f.request)).state, 'committing')
  await assert.rejects(restarted.run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second', 'opened', 'wake:first', 'wake:second'])
})

test('changed active record after wake prevents settled publication and replay', async t => {
  const f = await fixture(t, { changeActiveAfterWake: true })
  await f.source.run('prepare', f.request)
  await f.stop()
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  await access(join(f.txDir, 'admitted.json'))
  await assert.rejects(access(join(f.txDir, 'committed.json')), { code: 'ENOENT' })
  await f.publish()
  const restarted = f.restartTarget()
  assert.equal((await restarted.run('status', f.request)).state, 'committing')
  await assert.rejects(restarted.run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second', 'opened', 'wake:first', 'wake:second'])
})

test('failure to publish the admission marker leaves staged work unwoken', async t => {
  const f = await fixture(t)
  await f.source.run('prepare', f.request)
  await f.stop()
  await f.publish()
  await mkdir(join(f.txDir, 'admitted.json'), { mode: 0o700 })
  await assert.rejects(f.target.run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second'])
  const restarted = f.restartTarget()
  assert.equal((await restarted.run('status', f.request)).state, 'committing')
  await assert.rejects(restarted.run('commit', f.request))
  assert.deepEqual(f.events, ['first', 'second'])
})

test('controller refusal before first admission leaves committing and never skips to another checkpoint', async t => {
  let attempted = 0
  const f = await fixture(t, { core: { async resume() { attempted++; throw new Error('Controller refused session') } } })
  await f.source.run('prepare', f.request)
  await f.stop()
  await f.publish()
  await assert.rejects(f.target.run('commit', f.request))
  assert.equal((await f.target.run('status', f.request)).state, 'committing')
  await assert.rejects(f.target.run('commit', f.request))
  assert.equal(attempted, 1)
  assert.deepEqual(f.events, [])
})

test('status can observe pending preparation; world-readable intent is rejected', async t => {
  const { promise, resolve } = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const f = await fixture(t, { core: { begin() { entered.resolve(); return { checkpoints: promise, release() {} } } } })
  await chmod(join(f.txDir, 'intent.json'), 0o644)
  await assert.rejects(f.source.run('prepare', f.request))
  await chmod(join(f.txDir, 'intent.json'), 0o600)
  const pending = f.source.run('prepare', f.request)
  await entered.promise
  assert.equal((await f.source.run('status', f.request)).state, 'preparing')
  await assert.rejects(f.source.run('abort', f.request))
  resolve(checkpoints)
  assert.equal((await pending).state, 'prepared')
})

test('Typert host metadata exposes four named request endpoints', () => {
  for (const action of ['prepare', 'status', 'abort', 'commit']) {
    const invocation = metadata.invocations.find(d => d.service === 'companionHandover' && d.method === action)
    assert.equal(invocation.parameters[0].name, 'request')
  }
})
