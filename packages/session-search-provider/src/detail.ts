import { createHash, createHmac, randomBytes } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, interruptedTurnClosers, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import SessionQueryEngine, {
  buildSessionEventRecords, compileSessionTextFilter, extractSessionEventText, filterSessionEventDocuments,
  materializeSessionEventResultFilters, SessionQueryError, SessionSearchCursor,
  type SessionEventMetadataFilter, type SessionEventSearchHit, type SessionEventSearchPage,
} from '@deepseek-ai/dsh-session-query'
import { indexedTypes, slimText } from './documents.js'

const maxEvents = 10_000
const maxBytes = 32 * 1024 * 1024
const maxText = 32_768
const maxTextTotal = 4 * 1024 * 1024

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new SessionQueryError('Session search aborted', 'SESSION_QUERY_ABORTED', { cause: signal.reason })
}

export function normalizeSearch(request: { query: string; limit?: number; cursor?: string }) {
  const query = typeof request.query === 'string' ? request.query.trim().replace(/\s+/gu, ' ') : ''
  if (!query || query.includes('\0') || query.length > 2048) {
    throw new SessionQueryError('Expected 1–2048 characters of search text without NUL', 'SESSION_QUERY_INVALID_QUERY')
  }
  const limit = request.limit ?? 20
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new SessionQueryError('Expected a session search limit between 1 and 100', 'SESSION_QUERY_INVALID_LIMIT')
  }
  const cursor = request.cursor
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 8192)) throw invalidCursor()
  return { query, limit, ...(cursor === undefined ? {} : { cursor }) }
}

export function metadataFilters(filters: readonly SessionEventMetadataFilter[] = []): SessionEventMetadataFilter[] {
  return materializeSessionEventResultFilters(filters).map(filter => {
    if (filter.kind === 'text') throw new SessionQueryError('Search requires metadata filters', 'SESSION_QUERY_INVALID_FILTER')
    return filter
  })
}

function invalidCursor() {
  return new SessionQueryError('Invalid session search cursor', 'SESSION_QUERY_INVALID_CURSOR')
}

function tooLarge(): never {
  throw new SessionQueryError('Session exceeds the bounded detail-search budget', 'SESSION_QUERY_INDEX_FAILED')
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

type DetailRequest = ReturnType<typeof normalizeSearch> & { sessionId: SessionId; filters: SessionEventMetadataFilter[] }

/** Explicit detail search reads just one canonical cut, never growing the shared index. */
export class DetailSearch {
  private readonly key = randomBytes(32)

  async search(engine: SessionQueryEngine, host: Context, request: DetailRequest, signal: AbortSignal): Promise<SessionEventSearchPage> {
    checkAbort(signal)
    const { sessionId, query, filters, limit, cursor } = request
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new SessionQueryError('Expected a session id', 'SESSION_QUERY_INVALID_FILTER')
    }
    const normalizedFilters = filters.map(filter => JSON.stringify('values' in filter
      ? { kind: filter.kind, values: [...new Set(filter.values)].sort() } : filter)).sort()
    const fingerprint = digest(JSON.stringify([sessionId, query, normalizedFilters, limit]))
    let offset = 0
    let previousGeneration: string | undefined
    if (cursor !== undefined) {
      const [kind, requestHash, generation, start, signature, extra] = cursor.split('.')
      if (kind !== 'detail' || extra !== undefined || requestHash !== fingerprint || generation === undefined
        || start === undefined || !/^\d+$/u.test(start) || signature !== this.sign(`${requestHash}.${generation}.${start}`)) throw invalidCursor()
      previousGeneration = generation
      offset = Number(start)
    }

    const cut = await this.read(engine, host, sessionId, signal)
    if (cut.events.length > maxEvents) tooLarge()
    const records = buildSessionEventRecords(sessionId, cut.events)
    const candidates = filterSessionEventDocuments(records.map(record => ({ ...record, text: '' })), filters)
    const pattern = compileSessionTextFilter(query)
    const items: SessionEventSearchHit[] = []
    // Include the source revision/cursor and matched excerpts so a page never advances across a changed observation.
    const hash = createHash('sha256').update(JSON.stringify([cut.header, cut.revision]))
    let totalText = 0
    for (let i = candidates.length - 1; i >= 0; --i) {
      if (i % 64 === 0) {
        await setImmediate()
        checkAbort(signal)
      }
      const record = candidates[i]
      if (record === undefined) continue
      const event = cut.events[record.seq]
      if (event === undefined) continue
      const raw = indexedTypes.some(type => type === event.type) ? slimText(event) : extractSessionEventText(event)
      totalText += raw.length
      if (totalText > maxTextTotal) tooLarge()
      const text = raw.slice(0, maxText).trim().replace(/\s+/gu, ' ')
      const match = pattern.exec(text)
      if (!match) continue
      const start = Math.max(0, match.index - 55)
      const excerpt = text.slice(start, start + 200)
      const snippet = `${start === 0 ? '' : '…'}${excerpt}${start + 200 >= text.length ? '' : '…'}`
      hash.update(JSON.stringify([record.seq, record.time, record.surface, snippet]))
      const { text: _unused, ...metadata } = record
      items.push({ ...metadata, snippet })
    }
    checkAbort(signal)
    const generation = hash.digest('base64url')
    if (previousGeneration !== undefined && previousGeneration !== generation) {
      throw new SessionQueryError('Session changed during detail search', 'SESSION_QUERY_STALE_CURSOR')
    }
    const page = { session: structuredClone(cut.header), items: items.slice(offset, offset + limit) }
    if (offset + limit >= items.length) return page
    const payload = `${fingerprint}.${generation}.${offset + limit}`
    return { ...page, nextCursor: SessionSearchCursor(`detail.${payload}.${this.sign(payload)}`) }
  }

  private sign(value: string) {
    return createHmac('sha256', this.key).update(value).digest('base64url')
  }

  private async read(engine: SessionQueryEngine, host: Context, id: SessionId, signal: AbortSignal): Promise<{
    header: SessionHeader; events: readonly SessionEvent[]; revision: string
  }> {
    try {
      const live = host.sessions.get(id)
      if (live !== undefined) {
        if (live.seq > maxEvents) tooLarge()
        const cut = await engine.observeSession(id, { projectionMode: 'none', signal })
        try {
          if (cut.cursor + 1 > maxEvents) tooLarge()
          return { header: cut.header, events: cut.events, revision: `${cut.source}:${cut.revision ?? cut.cursor}` }
        } finally {
          cut[Symbol.dispose]()
        }
      }
      const persistence = host.get('sessionPersistence')
      const stored = await persistence?.stat(id, { signal })
      if (host.sessions.get(id) !== undefined) return this.read(engine, host, id, signal)
      if (persistence === undefined || stored === undefined) {
        throw new SessionQueryError('Session not found', 'SESSION_QUERY_SESSION_NOT_FOUND')
      }
      if ((stored.eventCount ?? 0) > maxEvents || (stored.sizeBytes ?? 0) > maxBytes) tooLarge()
      const handle = await persistence.open(id, 'read', { signal })
      const read = await (async () => {
        try { return await handle.read(0, maxEvents + 1, { signal }) }
        finally { await handle.close() }
      })()
      checkAbort(signal)
      if (host.sessions.get(id) !== undefined) return this.read(engine, host, id, signal)
      if (host.get('sessionPersistence')?.identity !== persistence.identity) {
        throw new SessionQueryError('Session persistence changed', 'SESSION_QUERY_PERSISTENCE_FAILED')
      }
      if (read.events.length > maxEvents) tooLarge()
      const events = [...read.events, ...interruptedTurnClosers(read.events)]
      return { header: handle.header, events, revision: `stored:${stored.revision}` }
    } catch (error) {
      checkAbort(signal)
      if (error instanceof SessionQueryError) throw error
      throw new SessionQueryError('Unable to read session detail', 'SESSION_QUERY_PERSISTENCE_FAILED', { cause: error })
    }
  }
}
