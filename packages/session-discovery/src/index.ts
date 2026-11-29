import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-session-query'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import type { DiscoveryRequest, DiscoveryItem, DiscoveryPage } from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Context { companionSessionDiscovery: CompanionSessionDiscovery }
}

const LIMIT = 40

/** Owner-only display search; the Companion provider determines the searchable corpus. */
export class CompanionSessionDiscovery extends TypertRemoteService {
  static inject = ['sessionQuery', 'remoteAccess']

  constructor(ctx: Context) { super(ctx, 'companionSessionDiscovery') }

  @Remote('search')
  async search(request: DiscoveryRequest, signal: AbortSignal): Promise<DiscoveryPage> {
    // Do not let calls without a verified owner rank or observe any corpus data.
    if (this.ctx.invocation?.peer.principal.kind !== 'owner' || !this.ctx.remoteAccess.allows({ kind: 'global' })) {
      throw new Error('Session discovery is not available to this caller')
    }
    signal.throwIfAborted()
    const query = request?.query
    const workspace = request?.workspace
    if (typeof query !== 'string' || query.trim() === '' || query.length > 500
      || (workspace !== undefined && (!Array.isArray(workspace) || workspace.length > 100
        || workspace.some(path => typeof path !== 'string' || path.length === 0 || path.length > 4096)))) {
      throw new Error('Invalid session discovery request')
    }
    const provider = this.ctx.sessionQuery
    if (!('searchStatus' in provider) || typeof provider.searchStatus !== 'function') {
      throw new Error('The Companion session search index is unavailable')
    }
    const readStatus = provider.searchStatus.bind(provider)
    const status = (): boolean => {
      const value: unknown = readStatus()
      if (typeof value !== 'object' || value === null || typeof Reflect.get(value, 'indexing') !== 'boolean') {
        throw new Error('The Companion session search index did not report freshness')
      }
      return Reflect.get(value, 'indexing') === true
    }
    const startedIndexing = status()
    if (workspace?.length === 0) return { items: [], hasMore: false, indexing: startedIndexing }
    const page = await provider.searchSessions({
      query: query.trim(),
      ...(workspace === undefined ? {} : { sessionFilters: [{ kind: 'cwd', values: workspace }] }),
      eventFilters: [{ kind: 'type', values: ['session/title', 'user/message', 'assistant/message'] },
        { kind: 'surface', values: ['current', 'log-only'] }],
      limit: LIMIT,
    }, { signal })
    signal.throwIfAborted()
    const items: DiscoveryItem[] = []
    for (const { header, bestMatch } of page.items.slice(0, LIMIT)) {
      const { sessionId, seq, type, time, snippet, surface } = bestMatch
      if (sessionId !== header.id || (workspace !== undefined && (header.cwd === undefined || !workspace.includes(header.cwd)))) continue
      if (type !== 'session/title' && type !== 'user/message' && type !== 'assistant/message') continue
      if (type === 'session/title' ? surface !== 'log-only' : surface !== 'current') continue
      items.push({ sessionId, seq, type, time, snippet: snippet.slice(0, 480), ...(header.cwd === undefined ? {} : { cwd: header.cwd }) })
    }
    return { items, hasMore: page.nextCursor !== undefined, indexing: startedIndexing || status() }
  }
}

export default CompanionSessionDiscovery
