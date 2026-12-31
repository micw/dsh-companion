export interface ActiveJobCount { sessionId: string; count: number }

export type OutlineEntry =
  | { kind: 'heading'; seq: number; ordinal: number; depth: number; text: string }
  | { kind: 'fork'; seq: number }
export interface OutlineRequest { sessionId: string; cursor?: string; limit?: number }
export interface OutlinePage {
  status: 'ready' | 'indexing' | 'unavailable'; entries: readonly OutlineEntry[]; inheritedThrough?: number; nextCursor?: string
}

export interface DiscoveryRequest { query: string; workspace?: string[] }
export interface DiscoveryItem { sessionId: string; seq: number; type: 'session/title' | 'user/message' | 'assistant/message'; snippet: string; time: number; cwd?: string }
export interface DiscoveryPage { items: DiscoveryItem[]; hasMore: boolean; indexing: boolean }
