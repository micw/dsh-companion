interface OutlineItem {
  readonly id: string;
  readonly text: string;
  readonly level: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface SessionOutlineResult {
  readonly inherited: OutlineItem[];
  readonly current: OutlineItem[];
  readonly fork: boolean;
  readonly phase: 'complete' | 'partial' | 'indexing' | 'unavailable' | 'error';
}

const PAGE_SIZE = 100;
const MAX_PAGES = 128;

/** Fetch bounded outline projections, never raw Session events or assistant streams. */
export async function readIndexedSessionOutline(
  fetchPage: (request: { limit: number; cursor?: string }) => Promise<unknown>,
  signal: AbortSignal,
  knownCut?: number,
): Promise<SessionOutlineResult> {
  let cursor: string | undefined;
  let forkCut = knownCut;
  let authoritativeCut: number | undefined;
  let phase: SessionOutlineResult['phase'] = 'partial';
  const entries: { seq: number; item: OutlineItem }[] = [];
  const cursors = new Set<string>();
  const identities = new Set<string>();
  for (let index = 0; index < MAX_PAGES; index++) {
    signal.throwIfAborted();
    try {
      const page = await fetchPage({ limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) });
      signal.throwIfAborted();
      if (!record(page)) throw new Error('Invalid indexed outline page');
      if (page.status === 'indexing' || page.status === 'unavailable') {
        phase = entries.length ? 'partial' : page.status;
        break;
      }
      if (page.status !== 'ready' || !Array.isArray(page.entries) || page.entries.length > PAGE_SIZE
        || (page.nextCursor !== undefined && (typeof page.nextCursor !== 'string' || page.nextCursor.length === 0
          || page.nextCursor.length > 512 || cursors.has(page.nextCursor) || page.entries.length === 0))
        || (page.inheritedThrough !== undefined && (typeof page.inheritedThrough !== 'number'
          || !Number.isSafeInteger(page.inheritedThrough) || page.inheritedThrough < -1))
        || (index > 0 && authoritativeCut !== page.inheritedThrough)) throw new Error('Invalid indexed outline page');
      const projected: typeof entries = [];
      let marker: number | undefined;
      for (const row of page.entries) {
        if (!record(row) || typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 0) {
          throw new Error('Invalid indexed outline row');
        }
        if (row.kind === 'fork') { marker = row.seq - 1; continue; }
        if (row.kind !== 'heading' || typeof row.ordinal !== 'number' || !Number.isSafeInteger(row.ordinal) || row.ordinal < 0
          || typeof row.depth !== 'number' || !Number.isInteger(row.depth) || row.depth < 0 || row.depth > 6
          || typeof row.text !== 'string' || row.text.length > 512) throw new Error('Invalid indexed outline heading');
        const id = `${row.seq}:${row.ordinal}`;
        if (identities.has(id)) throw new Error('Duplicate indexed outline row');
        identities.add(id);
        projected.push({ seq: row.seq, item: { id, text: row.text, level: row.depth } });
      }
      authoritativeCut = page.inheritedThrough;
      forkCut = authoritativeCut ?? marker ?? forkCut;
      entries.push(...projected);
      cursor = page.nextCursor;
      if (cursor === undefined) { phase = 'complete'; break; }
      cursors.add(cursor);
    } catch {
      signal.throwIfAborted();
      if (entries.length === 0) phase = 'error';
      break;
    }
  }
  const inherited: OutlineItem[] = [], current: OutlineItem[] = [];
  for (const { seq, item } of entries) {
    (forkCut !== undefined && seq <= forkCut ? inherited : current).push(item);
  }
  return { inherited, current, fork: forkCut !== undefined, phase };
}
