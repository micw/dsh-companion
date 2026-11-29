import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import { buildSessionEventRecords } from '@deepseek-ai/dsh-session-query'

export const indexedTypes = ['session/title', 'user/message', 'assistant/message'] as const
export type IndexedType = typeof indexedTypes[number]
const maxText = 32_768

export function slimText(event: SessionEvent): string {
  if (event.type === 'session/title') return event.data.title.slice(0, maxText)
  const blocks = event.type === 'user/message' && event.data.source.kind === 'user' ? event.data.content
    : event.type === 'assistant/message' ? event.data.message.content : []
  let text = ''
  for (const block of blocks) {
    if (block.type !== 'text') continue
    if (text) text += '\n'
    text += block.text.slice(0, maxText - text.length)
    if (text.length >= maxText) break
  }
  return text.trim()
}

export function slimDocuments(id: SessionId, events: readonly SessionEvent[]) {
  const records = buildSessionEventRecords(id, events)
  return records.flatMap((record, i) => {
    const { type, seq, time, surface } = record
    if (type !== 'session/title' && type !== 'user/message' && type !== 'assistant/message') return []
    const event = events[i]
    const text = event === undefined ? '' : slimText(event)
    return text ? [{ type, seq, time, surface, text }] : []
  })
}
