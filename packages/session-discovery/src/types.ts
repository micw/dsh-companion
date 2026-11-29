export interface DiscoveryRequest { query: string; workspace?: string[] }
export interface DiscoveryItem { sessionId: string; seq: number; type: 'session/title' | 'user/message' | 'assistant/message'; snippet: string; time: number; cwd?: string }
export interface DiscoveryPage { items: DiscoveryItem[]; hasMore: boolean; indexing: boolean }
