export type DocumentType = 'session/title' | 'user/message' | 'assistant/message'
export type DocumentSurface = 'current' | 'shadowed' | 'log-only'

export interface SearchDocument {
  seq: number
  time: number
  type: DocumentType
  surface: DocumentSurface
  text: string
}

export interface SessionSearchSnapshot<Header> {
  sessionId: string
  header: Header
  cwd: string | null
  parent: string | null
  origin?: string
  createdAt: number
  live: boolean
  persisted: boolean
  documents: readonly SearchDocument[]
  outline?: readonly OutlineEntry[]
}

export type OutlineEntry =
  | { kind: 'heading'; seq: number; ordinal: number; depth: number; text: string }
  | { kind: 'fork'; seq: number }

export interface OutlineRequest {
  sessionId: string
  cursor?: string
  limit?: number
}

export interface OutlinePage {
  status: 'ready' | 'indexing' | 'unavailable'
  entries: readonly OutlineEntry[]
  inheritedThrough?: number
  nextCursor?: string
}

export interface IndexedOutlinePage<Header> extends Omit<OutlinePage, 'status'> {
  session?: Header
}

type Range = { from?: number; to?: number }
export type SessionFilter =
  | { kind: 'id'; values: readonly string[] }
  | { kind: 'cwd' | 'parent' | 'origin'; values: readonly (string | null)[] }
  | ({ kind: 'created-at' } & Range)
  | { kind: 'availability'; values: readonly ('live' | 'persisted')[] }
export type EventFilter =
  | ({ kind: 'seq' | 'time' } & Range)
  | { kind: 'type' | 'surface'; values: readonly string[] }

export interface SearchRequest {
  query: string
  sessionId?: string
  sessionFilters?: readonly SessionFilter[]
  eventFilters?: readonly EventFilter[]
  limit?: number
  cursor?: string
  signal?: AbortSignal
}

export interface SearchHit<Header> extends Omit<SearchDocument, 'text'> {
  sessionId: string
  header: Header
  live: boolean
  persisted: boolean
  snippet: string
}

export interface SearchPage<Header> {
  generation: string
  /** Dirty writes were still queued when the committed result was delivered. */
  pending: boolean
  hits: readonly SearchHit<Header>[]
  session?: Header
  nextCursor?: string
}

export type IndexErrorCode = 'busy' | 'stale-cursor' | 'invalid-cursor' | 'closed' | 'unavailable' | 'invalid-request'

export class IndexError extends Error {
  constructor(readonly code: IndexErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'IndexError'
  }
}
