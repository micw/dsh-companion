import { type Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import SessionQueryEngine, {
  SessionQueryError, SessionSearchCursor, assertSessionHeadersCompatible, materializeSessionResultFilters,
  readColdSessionLog,
  type Config, type SessionRecord, type SessionEventSearchHit, type SessionEventSearchRequest,
  type SessionSearchExecContext, type SessionSearchRequest, type SessionQueryErrorCode,
} from '@deepseek-ai/dsh-session-query'
import { createSessionSearchIndex, IndexError, type OutlinePage, type OutlineRequest } from '@dsh-companion/session-search-index'
import { outlineEntries } from './outline.js'
import { indexedTypes, slimDocuments } from './documents.js'
import { DetailSearch, metadataFilters, normalizeSearch, checkAbort } from './detail.js'
import { setImmediate } from 'node:timers/promises'

export interface CompanionSessionQueryConfig extends Config {
  directory?: string
  reconcileIntervalMs?: number
}

/** Background index provider. Exact reads and traces remain owned by DSH. */
export default class CompanionSessionQueryEngine extends SessionQueryEngine {
  private readonly index: ReturnType<typeof createSessionSearchIndex<SessionRecord>>
  private readonly shutdown = new AbortController()
  private readonly detail = new DetailSearch()
  private readonly known = new Map<SessionId, { live?: Session; seq?: number; revision?: string; persisted: boolean }>()
  private cold = new Map<SessionId, SessionPersistenceSnapshot>()
  private coldIdentity: symbol | undefined
  private readonly dirty = new Set<SessionId>()
  private updatingLive: SessionId | undefined
  private timer: NodeJS.Timeout | undefined
  private timerDue = 0
  private running: Promise<void> | undefined
  private nextListing = 0
  private populated = false
  private listingFailed = false
  private readonly failed = new Set<SessionId>()
  private readonly interval: number

  constructor(private readonly host: Context, config: CompanionSessionQueryConfig = {}) {
    const interval = config.reconcileIntervalMs ?? 15_000
    if (!Number.isSafeInteger(interval) || interval < 25 || interval > 2_147_483_647) {
      throw new SessionQueryError('Invalid search reconciliation interval', 'SESSION_QUERY_INVALID_CONFIG')
    }
    super(host, config)
    this.interval = interval
    this.index = createSessionSearchIndex<SessionRecord>(config.directory === undefined ? {} : { directory: config.directory })
    const mark = (session: Session) => {
      this.dirty.add(session.id)
      this.schedule(25)
    }
    host.on('session/created', mark)
    host.on('session/event', (session, event) => {
      if (event.type === 'session/end-seed' || indexedTypes.some(type => type === event.type) || typeof event.surfaceOp === 'object') mark(session)
    })
    host.on('session/disposed', mark)
    host.effect(() => {
      this.schedule(0)
      return async () => {
        this.shutdown.abort()
        clearTimeout(this.timer)
        await this.running
        await this.index.close()
      }
    }, 'companion.sessionSearch')
  }

  /** Report whether discovery results may still be catching up with canonical history. */
  searchStatus(): { indexing: boolean } {
    return { indexing: !this.populated || this.listingFailed || this.failed.size > 0 || this.running !== undefined || this.dirty.size > 0 }
  }

  /** Never load history here: this reads only a committed, per-session SQLite projection. */
  async readOutline(request: OutlineRequest, signal: AbortSignal): Promise<OutlinePage> {
    signal = AbortSignal.any([signal, this.shutdown.signal])
    checkAbort(signal)
    const id = SessionId(request.sessionId)
    const indexing = { status: 'indexing', entries: [] } as const
    const unavailable = { status: 'unavailable', entries: [] } as const
    const freshness = () => {
      const live = this.host.sessions.get(id)
      const stored = this.cold.get(id)
      const known = this.known.get(id)
      if (this.failed.has(id)) return 'unavailable'
      if (this.dirty.has(id) || this.updatingLive === id) return 'indexing'
      if (live !== undefined) return known?.live === live ? 'ready' : 'indexing'
      if (!this.populated || this.listingFailed || this.coldIdentity !== this.host.get('sessionPersistence')?.identity) return 'indexing'
      if (stored === undefined) return 'unavailable'
      if (stored.formatStatus === 'migration-required') return 'unavailable'
      return known !== undefined && known.live === undefined && known.revision === stored.revision ? 'ready' : 'indexing'
    }
    const before = freshness()
    if (before !== 'ready') return before === 'indexing' ? indexing : unavailable
    const snapshot = this.known.get(id)
    try {
      const { session, entries, inheritedThrough, nextCursor } = await this.index.outline({ ...request, signal })
      checkAbort(signal)
      if (freshness() !== 'ready' || this.known.get(id) !== snapshot) return indexing
      if (session === undefined) return unavailable
      return { status: 'ready', entries,
        ...(inheritedThrough === undefined ? {} : { inheritedThrough }),
        ...(nextCursor === undefined ? {} : { nextCursor }) }
    } catch (error) {
      checkAbort(signal)
      if (error instanceof IndexError && (error.code === 'stale-cursor' || error.code === 'busy')) return indexing
      return unavailable
    }
  }

  override async searchSessions(request: SessionSearchRequest & { sidebarOnly?: boolean }, exec?: SessionSearchExecContext) {
    const normalized = normalizeSearch(request)
    const result = await this.query({ ...normalized,
      ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      sessionFilters: [
        ...materializeSessionResultFilters(request.sessionFilters ?? []),
        ...(request.sidebarOnly ? [{ kind: 'origin' as const, values: [null, 'rewind'] }] : []),
      ],
      eventFilters: metadataFilters(request.eventFilters),
    })
    return {
      items: result.hits.map(hit => ({ ...hit.header, bestMatch: this.eventHit(hit) })),
      ...(result.nextCursor === undefined ? {} : { nextCursor: SessionSearchCursor(result.nextCursor) }),
    }
  }

  override async searchEvents(request: SessionEventSearchRequest, exec?: SessionSearchExecContext) {
    const normalized = normalizeSearch(request)
    const filters = metadataFilters(request.filters)
    const typeClauses = filters.filter(filter => filter.kind === 'type')
    if (typeClauses.some(clause => clause.values.some(type =>
      !indexedTypes.some(indexed => indexed === type) && typeClauses.every(clause => clause.values.includes(type)),
    ))) {
      const signal = exec?.signal === undefined ? this.shutdown.signal : AbortSignal.any([exec.signal, this.shutdown.signal])
      return this.detail.search(this, this.host, { ...normalized, sessionId: request.sessionId, filters }, signal)
    }
    const result = await this.query({ ...normalized, sessionId: request.sessionId, eventFilters: filters, ...(exec?.signal === undefined ? {} : { signal: exec.signal }) })
    if (result.session === undefined) {
      throw new SessionQueryError(this.populated ? 'Session is not indexed' : 'Session search is still indexing',
        this.populated ? 'SESSION_QUERY_SESSION_NOT_FOUND' : 'SESSION_QUERY_INDEX_FAILED')
    }
    return {
      session: result.session.header,
      items: result.hits.map(hit => this.eventHit(hit)),
      ...(result.nextCursor === undefined ? {} : { nextCursor: SessionSearchCursor(result.nextCursor) }),
    }
  }

  private eventHit(hit: { sessionId: string; seq: number; type: SessionEventSearchHit['type']; time: number; surface: SessionEventSearchHit['surface']; snippet: string }): SessionEventSearchHit {
    const { sessionId, seq, type, time, surface, snippet } = hit
    return { sessionId: SessionId(sessionId), seq: SessionSeq(seq), type, time, surface, snippet }
  }

  private async query(request: Parameters<typeof this.index.query>[0]) {
    const signal = request.signal === undefined ? this.shutdown.signal : AbortSignal.any([request.signal, this.shutdown.signal])
    checkAbort(signal)
    try {
      return await this.index.query({ ...request, signal })
    } catch (error) {
      checkAbort(signal)
      const code: SessionQueryErrorCode = error instanceof IndexError && error.code === 'stale-cursor' ? 'SESSION_QUERY_STALE_CURSOR'
        : error instanceof IndexError && error.code === 'invalid-cursor' ? 'SESSION_QUERY_INVALID_CURSOR'
        : 'SESSION_QUERY_INDEX_FAILED'
      throw new SessionQueryError('Session index query failed', code, { cause: error })
    }
  }

  private schedule(delay: number) {
    if (this.shutdown.signal.aborted || this.running !== undefined) return
    if (this.timer !== undefined) {
      if (this.timerDue <= Date.now() + delay) return
      clearTimeout(this.timer)
    }
    this.timerDue = Date.now() + delay
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.reconcile().catch(() => {
        this.listingFailed = true
        if (!this.shutdown.signal.aborted) this.host.logger.warn('Companion session search reconciliation did not complete')
      }).finally(() => {
        this.running = undefined
        this.schedule(this.dirty.size > 0 ? 25 : Math.max(25, this.nextListing - Date.now()))
      })
    }, delay).unref()
  }

  private async reconcile() {
    const signal = this.shutdown.signal
    const persistence = this.host.get('sessionPersistence')
    const identity = persistence?.identity
    const listing = Date.now() >= this.nextListing || identity !== this.coldIdentity
    if (listing) this.nextListing = Date.now() + this.interval
    for (const session of this.host.sessions.list()) {
      if (this.known.get(session.id)?.live !== session) this.dirty.add(session.id)
    }
    await this.drainLive(signal)
    if (!listing) return
    const snapshots = await persistence?.list({ signal }) ?? []
    signal.throwIfAborted()
    if (this.host.get('sessionPersistence')?.identity !== identity) return
    this.listingFailed = false
    const old = this.cold
    this.cold = new Map(snapshots.map(row => [row.header.id, row]))
    if (this.coldIdentity !== identity) {
      this.coldIdentity = identity
      for (const [id, row] of this.known) if (row.live === undefined) {
        await this.index.remove(id)
        this.known.delete(id)
      }
    }
    for (const session of this.host.sessions.list()) {
      if (this.known.get(session.id)?.persisted !== this.cold.has(session.id)) this.dirty.add(session.id)
    }
    await this.drainLive(signal)
    for (const id of new Set([...old.keys(), ...this.known.keys()])) {
      if (!this.cold.has(id) && this.host.sessions.get(id) === undefined && this.known.has(id)) {
        await this.index.remove(id)
        this.known.delete(id)
      }
    }
    for (const id of this.failed) {
      if (!this.cold.has(id) && this.host.sessions.get(id) === undefined) this.failed.delete(id)
    }
    if (persistence !== undefined) for (const [id, stored] of this.cold) {
      signal.throwIfAborted()
      if (this.host.get('sessionPersistence')?.identity !== identity) return
      await this.drainLive(signal)
      if (this.host.sessions.get(id) !== undefined) continue
      const known = this.known.get(id)
      if (known !== undefined && known.live === undefined && known.revision === stored.revision) continue
      try {
        if (stored.formatStatus === 'migration-required') {
          await this.replace({ header: stored.header, live: false, persisted: true, formatStatus: stored.formatStatus }, [])
        } else {
          const log = await readColdSessionLog(persistence, id, signal)
          if (this.host.sessions.get(id) !== undefined || this.host.get('sessionPersistence')?.identity !== identity) continue
          assertSessionHeadersCompatible(log.header, stored.header)
          await this.replace({ header: log.header, live: false, persisted: true,
            ...(stored.formatStatus === undefined ? {} : { formatStatus: stored.formatStatus }) }, log.events)
        }
        this.known.set(id, { persisted: true, revision: stored.revision })
        this.failed.delete(id)
      } catch {
        signal.throwIfAborted()
        // A bad or unreadable log must not leave previous searchable content behind.
        if (this.known.has(id)) {
          await this.index.remove(id)
          this.known.delete(id)
        }
        this.failed.add(id)
        this.host.logger.warn('Companion session search could not index a stored session')
      }
      await setImmediate()
    }
    this.populated = true
  }

  private async drainLive(signal: AbortSignal) {
    const dirty = [...this.dirty]
    for (const id of dirty) {
      this.dirty.delete(id)
      this.updatingLive = id
      try {
        signal.throwIfAborted()
        const live = this.host.sessions.get(id)
        const known = this.known.get(id)
        if (live === undefined) {
          if (known?.live !== undefined) {
            await this.index.remove(id)
            this.known.delete(id)
            this.nextListing = 0
          }
          continue
        }
        const persisted = this.cold.has(id)
        if (known?.live === live && known.seq === live.seq && known.persisted === persisted) continue
        try {
          const observation = await this.observeSession(id, { projectionMode: 'none', signal })
          try {
            if (observation.source !== 'live' || this.host.sessions.get(id) !== live) continue
            const stored = this.cold.get(id)
            if (stored !== undefined) assertSessionHeadersCompatible(observation.header, stored.header)
            await this.replace({ header: observation.header, live: true, persisted, formatStatus: 'current' }, observation.events)
            this.known.set(id, { live, seq: observation.cursor + 1, persisted })
            this.failed.delete(id)
          } finally {
            observation[Symbol.dispose]()
          }
        } catch {
          signal.throwIfAborted()
          if (this.known.has(id)) {
            await this.index.remove(id)
            this.known.delete(id)
          }
          this.failed.add(id)
          this.host.logger.warn('Companion session search could not index a live session')
        }
        await setImmediate()
      } finally {
        this.updatingLive = undefined
      }
    }
  }

  private replace(record: SessionRecord, events: Parameters<typeof slimDocuments>[1]) {
    const { header, live, persisted } = record
    return this.index.replace({ sessionId: header.id, header: record, live, persisted, createdAt: header.createdAt,
      cwd: header.cwd ?? null, parent: header.parentSession ?? null,
      ...(header.origin === undefined ? {} : { origin: header.origin }),
      outline: outlineEntries(events), documents: slimDocuments(header.id, events) })
  }
}
