import { randomUUID } from 'node:crypto'
import { link, lstat, open, realpath, unlink } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'

import type { HandoverRequest, HandoverResult, State } from './types.js'

export interface Checkpoint { sessionId: string; seq: number; turnEndSeq: number; nonce: string }
export interface Core {
  begin(): { checkpoints: Promise<readonly Checkpoint[]>; release(): void }
  commit?(run: (resume: (checkpoint: Checkpoint) => Promise<void>) => Promise<void>): Promise<void>
}
export interface ManagedRuntime {
  root: string; deploymentId: string; directory: string; activeRecord: string; startupTransactionId?: string
}

const version = { formatVersion: 1, protocolVersion: 1 }
const maxBytes = 1024 * 1024
const txPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const reject = () => new Error('Managed runtime handover preconditions were not met')
const record = (x: unknown): Record<string, unknown> => {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) throw reject()
  return x as Record<string, unknown>
}
const absolute = (x: unknown): x is string => typeof x === 'string' && x.length <= 4096
  && !x.includes('\0') && isAbsolute(x) && normalize(x) === x
const matches = (re: RegExp, x: unknown): x is string => typeof x === 'string' && re.test(x)
function requestOf(input: unknown): HandoverRequest {
  const { transactionId, sourceDeploymentId, targetDeploymentId, targetDirectory } = record(input)
  if (!matches(txPattern, transactionId) || !matches(idPattern, sourceDeploymentId) || !matches(idPattern, targetDeploymentId)
    || sourceDeploymentId === targetDeploymentId || !absolute(targetDirectory)) throw reject()
  return { transactionId, sourceDeploymentId, targetDeploymentId, targetDirectory }
}
function checkpointsOf(input: unknown): Checkpoint[] {
  if (!Array.isArray(input) || input.length > 4096) throw reject()
  const seen = new Set<string>()
  return input.map(item => {
    const { sessionId, seq, turnEndSeq, nonce } = record(item)
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512 || seen.has(sessionId)
      || typeof nonce !== 'string' || !nonce || nonce.length > 512
      || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0
      || typeof turnEndSeq !== 'number' || !Number.isSafeInteger(turnEndSeq) || turnEndSeq < 0 || turnEndSeq >= seq) throw reject()
    seen.add(sessionId)
    return { sessionId, seq, turnEndSeq, nonce }
  })
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
async function privateDirectory(path: string): Promise<void> {
  const info = await lstat(path)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() || await realpath(path) !== path) throw reject()
}
async function read(path: string, privateFile = true): Promise<Record<string, unknown> | undefined> {
  let info
  try { info = await lstat(path) } catch (error) { if (missing(error)) return; throw error }
  if (!info.isFile() || info.size > maxBytes || info.uid !== process.getuid?.() || (info.mode & (privateFile ? 0o077 : 0o022)) !== 0) throw reject()
  const handle = await open(path, 'r')
  try {
    const actual = await handle.stat()
    if (actual.ino !== info.ino || actual.dev !== info.dev || actual.size !== info.size) throw reject()
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== info.size) throw reject()
    return record(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
  } finally { await handle.close() }
}
async function publish(dir: string, name: string, value: object): Promise<void> {
  const data = JSON.stringify(value)
  if (Buffer.byteLength(data) > maxBytes) throw reject()
  const temp = join(dir, `.handover-${randomUUID()}`)
  const file = await open(temp, 'wx', 0o600)
  try {
    try { await file.writeFile(data); await file.sync() } finally { await file.close() }
    await link(temp, join(dir, name))
    const parent = await open(dir, 'r')
    try { await parent.sync() } finally { await parent.close() }
  } finally { await unlink(temp) }
}
function bind(doc: Record<string, unknown>, request: HandoverRequest): void {
  for (const [key, value] of Object.entries({ ...version, ...request })) if (doc[key] !== value) throw reject()
}

/** Durable transaction orchestration; DSH remains the authority for checkpoints and replay. */
export class HandoverBridge {
  private lease: { transactionId: string; release(): void } | undefined
  private mutation = false
  private startupCompleted = false
  constructor(private readonly runtime: ManagedRuntime, private readonly core: Core) {
    if (!absolute(runtime.root) || !absolute(runtime.directory) || !absolute(runtime.activeRecord)
      || !matches(idPattern, runtime.deploymentId) || process.getuid === undefined
      || (runtime.startupTransactionId !== undefined && (!matches(txPattern, runtime.startupTransactionId) || !core.commit))) throw reject()
  }

  async run(op: 'prepare' | 'status' | 'abort' | 'commit', value: unknown): Promise<HandoverResult> {
    const request = requestOf(value)
    const { transactionId, sourceDeploymentId, targetDeploymentId, targetDirectory } = request
    const source = sourceDeploymentId === this.runtime.deploymentId
      && (!this.runtime.startupTransactionId || this.startupCompleted)
    const target = targetDeploymentId === this.runtime.deploymentId && targetDirectory === this.runtime.directory
      && transactionId === this.runtime.startupTransactionId
    if ((!source && !target) || ((op === 'prepare' || op === 'abort') && !source) || (op === 'commit' && !target)) throw reject()
    const result = (state: State, checkpointCount = 0) => ({ transactionId, sourceDeploymentId, targetDeploymentId, state, checkpointCount })
    await privateDirectory(this.runtime.root)
    const dir = join(this.runtime.root, transactionId)
    try { await privateDirectory(dir) } catch (error) { if (op === 'status' && missing(error)) return result('absent'); throw error }
    const load = async (name: string) => {
      const doc = await read(join(dir, `${name}.json`))
      if (doc) bind(doc, request)
      return doc
    }
    const save = (name: string, data = {}) => publish(dir, `${name}.json`, { ...version, ...request, ...data })
    const intent = await load('intent')
    if (!intent) { if (op === 'status') return result('absent'); throw reject() }
    // Phase markers are immutable. An interrupted committing phase is intentionally not retryable.
    const snapshot = async () => {
      const prepared = await load('prepared')
      const checkpoints = prepared ? checkpointsOf(prepared.checkpoints) : []
      const state: State = await load('committed') ? 'committed' : await load('committing') ? 'committing'
        : await load('aborted') ? 'aborted' : await load('aborting') || await load('failed') ? 'failed'
          : prepared ? 'prepared' : await load('preparing') ? 'preparing' : 'absent'
      return { state, checkpoints }
    }
    if (op === 'status') {
      const s = await snapshot()
      if (target && s.state === 'committed' && !this.startupCompleted) throw reject()
      return result(s.state, s.checkpoints.length)
    }
    if (this.mutation) throw reject()
    this.mutation = true
    try {
      const { state, checkpoints } = await snapshot()
      if (op === 'prepare') {
        if (state === 'prepared' && this.lease?.transactionId === transactionId) return result('prepared', checkpoints.length)
        if (state !== 'absent' || this.lease || targetDirectory === this.runtime.directory) throw reject()
        await save('preparing')
        try {
          const lease = this.core.begin()
          this.lease = { transactionId, release: () => lease.release() }
          const acquired = checkpointsOf(await lease.checkpoints)
          await save('prepared', { checkpoints: acquired })
          return result('prepared', acquired.length)
        } catch {
          await save('failed')
          throw reject()
        }
      }
      if (op === 'abort') {
        if (state === 'aborted' && !this.lease) return result('aborted', checkpoints.length)
        if ((state !== 'prepared' && state !== 'failed') || this.lease?.transactionId !== transactionId
          || await load('source-stopped') || await load('committing')) throw reject()
        // Block commit before releasing admission; publish completion only after release.
        await save('aborting')
        this.lease.release()
        this.lease = undefined
        await save('aborted')
        return result('aborted', checkpoints.length)
      }
      if ((state !== 'prepared' && state !== 'committed') || !await load('source-stopped')) throw reject()
      const verifyActive = async () => {
        const active = await read(this.runtime.activeRecord, false)
        if (active?.formatVersion !== 1 || active.directory !== this.runtime.directory) throw reject()
      }
      await verifyActive()
      if (state === 'committed') {
        if (!this.startupCompleted) throw reject()
        return result('committed', checkpoints.length)
      }
      const commit = this.core.commit
      if (!commit) throw reject()
      await save('committing')
      await commit(async resume => {
        for (const checkpoint of checkpoints) {
          await verifyActive()
          await resume(checkpoint)
        }
        await verifyActive()
        // Record durable admission while the core still holds every recovery wake.
        // This is not a settlement marker and never authorizes automatic retry.
        await save('admitted')
      })
      await verifyActive()
      await save('committed')
      this.startupCompleted = true
      return result('committed', checkpoints.length)
    } finally { this.mutation = false }
  }
}
