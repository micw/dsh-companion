export type Runtime = { runtimeId: string; name: string };
export type Session = { sessionId: string; displayTitle: string; cwd: string; running: boolean };
export type SinkEvent = { type: string; args: unknown[] };
export function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function runtimes(value: unknown): Runtime[] {
  if (!Array.isArray(value) || !value.every(v => record(v) && typeof v.runtimeId === 'string' && typeof v.name === 'string')) throw new Error('Invalid runtime list');
  return value as Runtime[];
}
export function sessions(value: unknown): Session[] {
  const list = record(value) ? value.sessions : value;
  if (!Array.isArray(list)) throw new Error('Invalid session list');
  return list.map(v => {
    if (!record(v) || typeof v.sessionId !== 'string' || !(typeof v.title === 'string' || typeof v.displayTitle === 'string') || (v.cwd !== undefined && typeof v.cwd !== 'string') || (v.running !== undefined && typeof v.running !== 'boolean')) throw new Error('Invalid session list');
    return { sessionId: v.sessionId, displayTitle: typeof v.displayTitle === 'string' ? v.displayTitle : v.title as string, cwd: typeof v.cwd === 'string' ? v.cwd : 'Unknown directory', running: v.running === true };
  });
}
export type SearchHit = { sessionId: string; snippet: string; titleMatch: boolean };
export function searchResults(value: unknown) {
  if (!record(value) || !Array.isArray(value.items) || value.items.length > 40
    || typeof value.hasMore !== 'boolean' || typeof value.indexing !== 'boolean') throw new Error('Invalid search response');
  const hits = new Map<string, SearchHit>();
  for (const item of value.items) {
    if (!record(item) || typeof item.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(item.sessionId)
      || hits.has(item.sessionId) || typeof item.snippet !== 'string' || item.snippet.length > 480
      || typeof item.titleMatch !== 'boolean') throw new Error('Invalid search result');
    hits.set(item.sessionId, { sessionId: item.sessionId, snippet: item.snippet, titleMatch: item.titleMatch });
  }
  return { hits, hasMore: value.hasMore, indexing: value.indexing };
}
export class IndeterminateError extends Error { constructor() { super('Outcome indeterminate. Check session history before retrying; nothing was replayed.'); } }
export class Transport {
  private closed = false;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private socket: WebSocket, private notify: (frame: Record<string, unknown>) => void, private status: (text: string) => void) {
    socket.addEventListener('message', e => {
      if (this.closed) return;
      try {
        const f: unknown = JSON.parse(String(e.data));
        if (!record(f) || typeof f.type !== 'string') throw new Error('Invalid server frame');
        if (f.type === 'response') {
          if (typeof f.id !== 'string' || typeof f.ok !== 'boolean') throw new Error('Invalid response');
          const p = this.pending.get(f.id);
          if (!p) { status('Unknown response: outcome indeterminate. Check history before retrying.'); return; }
          clearTimeout(p.timer); this.pending.delete(f.id);
          if (f.ok) p.resolve(f.result);
          else if (record(f.error) && f.error.indeterminate === true) p.reject(new IndeterminateError());
          else p.reject(new Error(typeof f.error === 'string' ? f.error : record(f.error) && typeof f.error.message === 'string' ? f.error.message : 'Request failed'));
        } else if (f.type === 'event' || f.type === 'runtimes') notify(f);
        else throw new Error('Unknown server frame');
      } catch (e) { status(e instanceof Error ? e.message : 'Invalid server frame'); }
    });
    socket.addEventListener('close', () => { if (this.closed) return; this.closed = true; this.fail(); status('Disconnected. Recovering connection; pending outcomes are indeterminate. Check history before retrying.'); });
  }
  request(runtimeId: string, operation: string, payload: unknown): Promise<unknown> {
    if (this.closed || this.socket.readyState !== 1) return Promise.reject(new Error('Not connected'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new IndeterminateError()); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ type: 'request', id, runtimeId, operation, payload })); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new IndeterminateError()); }
    });
  }
  private fail() { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new IndeterminateError()); } this.pending.clear(); }
  close() { this.closed = true; this.fail(); this.socket.close(); }
}
export function websocketURL(base: string): string { const url = new URL('./client', base); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; return url.href; }
export function draftKey(runtime: string, session: string): string { return `dsh-companion:draft:${JSON.stringify([runtime, session])}`; }
