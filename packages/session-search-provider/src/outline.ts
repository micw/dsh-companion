import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import type { OutlineEntry } from '@dsh-companion/session-search-index'

/** Project recorded Session title revisions and the canonical fork boundary. */
export function outlineEntries(events: readonly SessionEvent[]): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  // Nested forks can carry older markers in their inherited history. Only the
  // last inherited marker identifies the currently indexed session's boundary.
  const fork = events.findLast(event => event.type === 'session/end-seed' && event.data.inherited === true)
  for (const event of events) {
    const { seq } = event
    if (event === fork) entries.push({ kind: 'fork', seq })
    if (event.type === 'session/title') {
      entries.push({ kind: 'heading', seq, ordinal: 0, depth: 0, text: event.data.title })
    }
  }
  return entries
}
