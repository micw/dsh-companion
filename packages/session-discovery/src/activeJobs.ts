import type { ActiveJobCount } from './types.js'

// Only the injected registry projections needed for sidebar counts.
interface JobRow { owner?: string; status: string }
type JobEvent = { type: 'output' } | { type: 'registered' | 'stopping' | 'progress' | 'settled' | 'removed'; job: JobRow }
export interface ActivityServices {
  agents: { list(): { id: string }[] }
  jobs: {
    list(owner: string): JobRow[]
    events: { subscribe(filter: { owners: 'all' }, listener: (event: JobEvent) => void): () => void }
  }
}

const FLUSH_MS = 100

export async function* streamActiveJobs({ agents, jobs }: ActivityServices, signal: AbortSignal): AsyncIterable<ActiveJobCount[]> {
  signal.throwIfAborted()
  const counts = new Map<string, number>()
  const frame = () => Array.from(counts, ([sessionId, count]) => ({ sessionId, count }))
  function refresh(owner: string) {
    let count = 0
    for (const job of jobs.list(owner)) {
      if (job.owner === owner && (job.status === 'running' || job.status === 'stopping')) count++
    }
    if (count === (counts.get(owner) ?? 0)) return false
    if (count) counts.set(owner, count)
    else counts.delete(owner)
    return true
  }

  // Keep only dirty owners under backpressure, not a queue of events or frames.
  const dirty = new Set<string>()
  let wake: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    if (wake && timer === undefined) timer = setTimeout(wake, FLUSH_MS)
  }
  const unsubscribe = jobs.events.subscribe({ owners: 'all' }, event => {
    if (event.type === 'output' || event.type === 'progress' || event.job.owner === undefined) return
    dirty.add(event.job.owner)
    schedule()
  })
  function dispose() {
    signal.removeEventListener('abort', dispose)
    clearTimeout(timer)
    wake?.()
    unsubscribe()
  }
  signal.addEventListener('abort', dispose, { once: true })
  try {
    for (const { id } of agents.list()) refresh(id)
    yield frame()
    while (!signal.aborted) {
      await new Promise<void>(resolve => {
        wake = resolve
        if (dirty.size) schedule()
      })
      wake = undefined
      timer = undefined
      if (signal.aborted) return
      let changed = false
      for (const owner of dirty) {
        if (refresh(owner)) changed = true
      }
      dirty.clear()
      if (changed) yield frame()
    }
  } finally {
    if (!signal.aborted) dispose()
  }
}
