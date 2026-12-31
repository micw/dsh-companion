import { stripVTControlCharacters } from 'node:util';
import type { CanonicalClientGraph } from './dshClient';

export interface DshBackgroundItem {
  readonly id: string;
  readonly kind: 'agent' | 'command' | 'job';
  readonly label: string;
  readonly startedAt?: number;
  readonly status: 'running' | 'stopping';
  readonly detail?: string;
  readonly canFollow?: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function offset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function plain(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, '');
}

/** Ordinary forks and rewinds start new trees. Side chats do not own activity in the main view. */
function rootOf(byId: Record<string, unknown>, id: string): string | undefined {
  const path = new Set<string>();
  while (id && !path.has(id)) {
    const row = byId[id];
    if (!record(row) || row.id !== id || typeof row.running !== 'boolean') return undefined;
    if (row.origin === undefined || row.origin === 'rewind') return id;
    if (row.origin !== 'subagent' || typeof row.parentId !== 'string') return undefined;
    path.add(id);
    id = row.parentId;
  }
  return undefined;
}

/** SDK catalog-only children live in byId but not necessarily in ids. */
export function backgroundRoots(byId: Record<string, unknown>, owners?: ReadonlySet<string>): Set<string> {
  const roots = new Set<string>();
  for (const [id, row] of Object.entries(byId)) {
    if (!owners?.has(id) && !(record(row) && row.origin === 'subagent' && row.running === true)) continue;
    const root = rootOf(byId, id);
    if (root !== undefined) roots.add(root);
  }
  return roots;
}

function descendants(byId: Record<string, unknown>, sessionId: string, owners?: ReadonlySet<string>): DshBackgroundItem[] {
  const items: DshBackgroundItem[] = [];
  // Owner updates visit just the sparse active set; full Session changes project running agents.
  for (const id of owners ?? Object.keys(byId)) {
    const row = byId[id];
    if (!record(row) || row.origin !== 'subagent' || row.running !== (owners === undefined)
      || typeof row.displayTitle !== 'string' || rootOf(byId, id) !== sessionId) continue;
    const label = plain(row.displayTitle).slice(0, 512) || id;
    items.push(owners === undefined ? { id, kind: 'agent', label, status: 'running' }
      : { id: `descendant:${id}`, kind: 'job', label: `Background work: ${label}`, status: 'running' });
  }
  return items;
}

interface Stream extends AsyncIterable<{ value: unknown; accept(): void }> {
  restart(): void;
  dispose(): Promise<void>;
}

/** The Node SDK mounts generated Remote methods and Gateway supervision, not the Web UI jobs service. */
export interface StreamOptions {
  name: string;
  open(signal: AbortSignal): AsyncIterable<unknown>;
  ended(accepted: boolean): Error;
  carrierFailed(): void;
}

export type StreamFactory = (options: StreamOptions) => Stream;

type Method = (...args: unknown[]) => AsyncIterable<unknown>;
function method(namespace: unknown, key: string): Method | undefined {
  if (!record(namespace) || typeof namespace[key] !== 'function') return undefined;
  return namespace[key].bind(namespace);
}

function watchStream(
  graph: CanonicalClientGraph, name: string, open: StreamOptions['open'],
  receive: (value: unknown) => boolean, invalidate: () => void,
): (() => void) | undefined {
  let stream: Stream;
  if (typeof graph.remote.$stream !== 'function') return undefined;
  try {
    stream = graph.remote.$stream({
      name, open, carrierFailed: invalidate,
      ended(accepted) {
        // A Host reload can cleanly end a generation without failing the carrier.
        if (accepted) { invalidate(); stream.restart(); }
        return new Error(`${name} ended unexpectedly`);
      },
    });
  } catch {
    return undefined; // Older SDKs may not support supervised streams.
  }
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void stream.dispose();
  };
  void (async () => {
    try {
      for await (const item of stream) {
        if (stopped || !receive(item.value)) break;
        item.accept();
      }
    } catch {
      // An unavailable or incompatible optional stream must not fail the Session.
    } finally {
      if (!stopped) { stop(); invalidate(); }
    }
  })();
  return stop;
}

/** One sparse direct-owner set per graph, never a stream per child or sidebar row. */
export function watchJobOwners(graph: CanonicalClientGraph, publish: (ids: ReadonlySet<string>) => void): (() => void) | undefined {
  const active = method(graph.remote.companionSessionDiscovery, 'activeJobs');
  if (!active) return undefined;
  return watchStream(graph, 'Active jobs', signal => active(signal), frame => {
    if (!Array.isArray(frame)) return false;
    const ids = new Set<string>();
    for (const row of frame) {
      if (!record(row) || typeof row.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(row.sessionId)
        || ids.has(row.sessionId) || !offset(row.count) || row.count === 0) return false;
      ids.add(row.sessionId);
    }
    publish(ids);
    return true;
  }, () => publish(new Set()));
}

function liveJobs(frame: unknown, sessionId: string, canFollow: boolean): DshBackgroundItem[] {
  const jobs: DshBackgroundItem[] = [];
  if (!record(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) return jobs;
  const seen = new Set<string>();
  for (const job of frame.jobs) {
    if (!record(job) || job.owner !== sessionId || (job.status !== 'running' && job.status !== 'stopping')
      || typeof job.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(job.id) || seen.has(job.id)
      || typeof job.label !== 'string' || !job.label || typeof job.kind !== 'string' || !job.kind
      || !offset(job.startedAt) || (job.progress !== undefined && typeof job.progress !== 'string')) continue;
    seen.add(job.id);
    jobs.push({ id: job.id, kind: job.kind === 'bash' || job.kind === 'pwsh' ? 'command' : 'job',
      label: job.label, status: job.status, startedAt: job.startedAt, canFollow,
      ...(job.progress ? { detail: plain(job.progress).slice(0, 512) } : {}),
    });
  }
  return jobs;
}

/** One retained chat's live projections. No activity affects the main Session's running bit. */
export class BackgroundActivity {
  private jobs?: DshBackgroundItem[];
  private owners?: ReadonlySet<string>;
  private agents: DshBackgroundItem[] = [];
  private initialWait?: NodeJS.Timeout;
  private readonly foreground = new Map<string, string>();
  private readonly observers = new Set<() => void>();
  private readonly stopRows?: () => void;
  private readonly stopOwners?: () => void;
  private readonly follow: Method | undefined;
  private previous = '';
  private callsChanged = false;

  constructor(private readonly graph: CanonicalClientGraph, private readonly sessionId: string,
    private readonly publish: (items: readonly DshBackgroundItem[]) => void) {
    const list = method(graph.remote.job, 'list');
    this.follow = method(graph.remote.job, 'follow');
    this.stopRows = list ? watchStream(graph, 'Session jobs', signal => list({ sessionId }, signal), frame => {
      this.jobs = liveJobs(frame, sessionId, this.follow !== undefined);
      this.emit();
      return true;
    }, () => { this.jobs = []; this.emit(); }) : undefined;
    this.stopOwners = watchJobOwners(graph, owners => { this.owners = owners; this.emit(); });
    if (!this.stopRows) this.jobs = [];
    if (!this.stopOwners) this.owners = new Set();
    // Do not announce an idle restore until initial baselines arrive. A silent optional
    // endpoint must not prevent acknowledging the main Turn indefinitely.
    if (!this.jobs || !this.owners) this.initialWait = setTimeout(() => {
      this.initialWait = undefined;
      this.emit();
    }, 5000);
  }

  refresh(): void {
    const list = this.graph.sessions.list.getSnapshot();
    this.agents = record(list) && record(list.byId) ? descendants(list.byId, this.sessionId) : [];
    this.emit();
  }

  /** Bash and PowerShell register even foreground calls. Their JobView omits the call id. */
  event(type: unknown, data: Record<string, unknown>): void {
    if (type !== 'turn/start' && type !== 'turn/end' && type !== 'tool/call' && type !== 'tool/result') return;
    this.callsChanged = true;
    if (type === 'turn/start' || type === 'turn/end') this.foreground.clear();
    if (type === 'tool/result' && record(data.message) && record(data.message.source)
      && typeof data.message.source.callId === 'string') this.foreground.delete(data.message.source.callId);
    if (type !== 'tool/call' || (data.name !== 'bash' && data.name !== 'pwsh') || typeof data.callId !== 'string') return;
    let args = data.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return; }
    }
    if (record(args) && args.run_in_background !== true && typeof args.command === 'string') {
      this.foreground.set(data.callId, args.command);
    }
  }

  reset(): void {
    this.previous = '';
    this.foreground.clear();
  }

  flushCalls(): void {
    if (this.callsChanged) this.emit();
  }

  private emit(): void {
    this.callsChanged = false;
    const items: DshBackgroundItem[] = [];
    if (this.graph.connection.state.getSnapshot() === 'connected') {
      items.push(...this.agents);
      const list = this.graph.sessions.list.getSnapshot();
      if (this.owners?.size && record(list) && record(list.byId)) {
        items.push(...descendants(list.byId, this.sessionId, this.owners));
      }
      const jobs = this.jobs ?? [];
      const pending = [...this.foreground.values()];
      // Prefer hiding the newest match, not a pre-existing identical background command.
      const hidden = new Set<string>();
      for (const job of [...jobs].reverse()) {
        if (job.kind !== 'command') continue;
        const index = pending.indexOf(job.label);
        if (index >= 0) { pending.splice(index, 1); hidden.add(job.id); }
      }
      for (const job of jobs) {
        if (!hidden.has(job.id)) items.push({ ...job, label: plain(job.label).slice(0, 512) || job.id });
      }
    }
    if (this.initialWait && items.length === 0 && (!this.jobs || !this.owners)) return;
    clearTimeout(this.initialWait);
    this.initialWait = undefined;
    const key = JSON.stringify(items);
    if (this.previous === key) return;
    this.previous = key;
    this.publish(items);
  }

  watchOutput(jobId: string, onOutput: (text: string) => void): () => void {
    const { follow, sessionId } = this;
    if (!follow || !this.jobs?.some(job => job.id === jobId)) return () => {};
    let tail = '';
    let from: number | undefined;
    let anchored = false;
    const stop = watchStream(this.graph, 'Job output', signal => {
      anchored = false;
      return follow({ sessionId, jobId, ...(from === undefined ? {} : { from }) }, signal);
    }, frame => {
      if (!record(frame)) return false;
      if (frame.type === 'opened') {
        if (anchored || !record(frame.job) || frame.job.owner !== sessionId || frame.job.id !== jobId
          || !offset(frame.from) || (from !== undefined && frame.from !== from)) return false;
        from = frame.from;
        anchored = true;
        return true;
      }
      if (!anchored || frame.type !== 'output' || !Array.isArray(frame.chunks) || !offset(frame.next)
        || from === undefined || frame.next < from) return false;
      for (const chunk of frame.chunks) {
        if (!record(chunk) || !offset(chunk.at) || chunk.at < from || typeof chunk.text !== 'string') return false;
        tail = (tail + chunk.text).slice(-32_768);
      }
      if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
      from = frame.next;
      onOutput(plain(tail));
      return true;
    }, () => { anchored = false; });
    if (!stop) return () => {};
    this.observers.add(stop);
    return () => { this.observers.delete(stop); stop(); };
  }

  dispose(): void {
    clearTimeout(this.initialWait);
    this.stopRows?.();
    this.stopOwners?.();
    for (const stop of this.observers) stop();
    this.observers.clear();
    this.publish([]);
  }
}
