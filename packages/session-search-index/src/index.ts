import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { IndexError, type IndexErrorCode, type IndexedOutlinePage, type OutlineRequest, type SearchPage, type SearchRequest, type SessionSearchSnapshot } from './types.js'
import { workerSource } from './worker.js'

export * from './types.js'

export interface SessionSearchIndexOptions {
  /** Existing directory in which to create a private, disposable working directory. */
  directory?: string
}

type Job = {
  kind: 'write' | 'query'
  data: unknown
  resolve(result: unknown): void
  reject(reason: unknown): void
  active?: boolean
}
type Reply = { ready: true } | { ok: true; result: unknown } | { ok: false; code: IndexErrorCode }
const MAX_OUTSTANDING_PER_LANE = 32
const MAX_WRITES_PER_COMMIT = 4
const messages: Record<IndexErrorCode, string> = {
  'busy': 'The session index queue is full; retry later.',
  'closed': 'The session index is closed.',
  'unavailable': 'The session index operation failed.',
  'invalid-request': 'The session search request is invalid or exceeds index limits.',
  'invalid-cursor': 'The cursor does not belong to this search request.',
  'stale-cursor': 'The indexed snapshot changed; restart the search without the cursor.',
}

export class SessionSearchIndex<Header> {
  readonly #startup: Promise<void>
  #worker?: Worker
  #directory?: string
  #ready = false
  #failure?: IndexError
  #closing?: Promise<void>
  #active: Job[] = []
  #dirty: Job[] = []
  #reads: Job[] = []
  #last: Job['kind'] = 'write'

  constructor(options: SessionSearchIndexOptions = {}) {
    const parent = options.directory ?? tmpdir()
    this.#startup = (options.directory === undefined ? Promise.resolve() : mkdir(parent, { recursive: true, mode: 0o700 }))
      .then(() => mkdtemp(join(parent, 'dsh-search-'))).then(directory => {
      this.#directory = directory
      if (this.#failure) return
      const worker = new Worker(workerSource, {
        eval: true,
        execArgv: [],
        workerData: { path: join(directory, 'index.sqlite') },
      })
      this.#worker = worker
      worker.on('message', (reply: Reply) => this.#onMessage(reply))
      worker.on('error', () => this.#fail())
      worker.on('exit', () => this.#fail())
    }).catch(() => this.#fail())
  }

  /** Replace one complete logical snapshot. The header must be JSON data. */
  replace(snapshot: SessionSearchSnapshot<Header>): Promise<void> {
    return this.#enqueue('write', () => ({ sessionId: snapshot.sessionId, snapshot: structuredClone(snapshot) }))
  }

  /** Remove a session and its documents at the next commit. */
  remove(sessionId: string): Promise<void> {
    return this.#enqueue('write', () => ({ sessionId }))
  }

  /** Read one committed generation without awaiting dirty work in the queue. */
  query({ signal, ...request }: SearchRequest): Promise<SearchPage<Header>> {
    return this.#enqueue('query', () => ({ search: structuredClone(request) }), signal)
  }

  /** Read a bounded outline page on the shared read lane. */
  outline({ signal, ...request }: OutlineRequest & { signal?: AbortSignal }): Promise<IndexedOutlinePage<Header>> {
    return this.#enqueue('query', () => ({ outline: structuredClone(request) }), signal)
  }

  /** Reject outstanding operations, stop the worker, then remove only its private directory. */
  close(): Promise<void> {
    this.#stop(new IndexError('closed', messages.closed))
    return this.#cleanup()
  }

  #enqueue<T>(kind: Job['kind'], capture: () => unknown, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      if (this.#failure) return reject(this.#failure)
      const queue = kind === 'write' ? this.#dirty : this.#reads
      if (queue.length + (this.#active[0]?.kind === kind ? this.#active.length : 0) >= MAX_OUTSTANDING_PER_LANE) {
        return reject(new IndexError('busy', messages.busy))
      }
      const job: Job = {
        kind,
        data: capture(),
        resolve: value => { signal?.removeEventListener('abort', abort); resolve(value as T) },
        reject: reason => { signal?.removeEventListener('abort', abort); reject(reason) },
      }
      const abort = () => {
        if (!job.active) {
          const index = queue.indexOf(job)
          if (index >= 0) queue.splice(index, 1)
        }
        job.reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      queue.push(job)
      this.#dispatch()
    })
  }

  #dispatch(): void {
    const worker = this.#worker
    if (!worker || !this.#ready || this.#failure || this.#active.length) return
    let data: unknown
    if (this.#reads.length && (this.#last === 'write' || !this.#dirty.length)) {
      this.#active = this.#reads.splice(0, 1)
      this.#last = 'query'
      data = this.#active[0]?.data
    } else if (this.#dirty.length) {
      this.#active = this.#dirty.splice(0, MAX_WRITES_PER_COMMIT)
      this.#last = 'write'
      data = this.#active.map(job => job.data)
    } else {
      worker.unref()
      return
    }
    for (const job of this.#active) job.active = true
    worker.ref()
    try {
      worker.postMessage({ kind: this.#last, data })
    } catch {
      this.#fail()
    }
  }

  #onMessage(reply: Reply): void {
    if (this.#failure) return
    if ('ready' in reply) {
      this.#ready = true
    } else {
      const active = this.#active
      this.#active = []
      for (const job of active) {
        if (!reply.ok) job.reject(new IndexError(reply.code, messages[reply.code]))
        else if (job.kind === 'query') job.resolve({ ...(reply.result as object), pending: this.#dirty.length > 0 })
        else job.resolve(undefined)
      }
    }
    this.#dispatch()
  }

  #stop(error: IndexError): void {
    if (this.#failure) return
    this.#failure = error
    for (const job of [...this.#active, ...this.#dirty, ...this.#reads]) job.reject(error)
    this.#active = []
    this.#dirty.length = 0
    this.#reads.length = 0
  }

  #fail(): void {
    if (this.#failure) return
    this.#stop(new IndexError('unavailable', messages.unavailable))
    // Failure cleanup is also observable if the owner subsequently calls close().
    void this.#cleanup().catch(() => {})
  }

  #cleanup(): Promise<void> {
    return this.#closing ??= this.#startup.then(async () => {
      await this.#worker?.terminate()
      if (this.#directory) await rm(this.#directory, { recursive: true, force: true })
    })
  }
}

/** Start a disposable index without waiting on SQLite or filesystem initialization. */
export function createSessionSearchIndex<Header>(options?: SessionSearchIndexOptions): SessionSearchIndex<Header> {
  return new SessionSearchIndex(options)
}
