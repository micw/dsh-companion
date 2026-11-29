const researchTools = new Set(['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read', 'reference_sessions']);
const isSessionId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const record = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

/** Enhances only versioned results of the known research tools, preserving the original result. */
export function renderSessionReferences(document: Document, tool: string, detail: string, openSession: (id: string) => void): HTMLElement | undefined {
    if (!researchTools.has(tool) || detail.length > 128_000) return;
    let value: Record<string, unknown> | undefined;
    try { value = record(JSON.parse(detail)); } catch { return; }
    if (value?.kind !== 'dsh-companion.session-research' || value.version !== 1) return;
    const candidates: unknown[] = tool === 'session_search' || tool === 'session_event_search'
        ? (Array.isArray(value.hits) ? value.hits : [])
        : tool === 'reference_sessions' ? (Array.isArray(value.references) ? value.references : [])
        : tool === 'session_trace'
            ? [value.target, ...(Array.isArray(value.ancestors) ? value.ancestors : []), ...(Array.isArray(value.descendants) ? value.descendants : [])]
            : [tool === 'session_event_read' ? { ...record(value.target), sessionId: value.sessionId } : value.target];
    const result = document.createElement('div');
    result.className = 'session-references';
    if (value.indexing === true) {
        const status = document.createElement('p');
        status.textContent = 'The search index was updating. These references may be incomplete or out of date.';
        result.append(status);
    }
    const seen = new Set<string>();
    for (const candidate of candidates.slice(0, 60)) {
        const item = record(candidate);
        if (!item || !isSessionId(item.sessionId)) continue;
        const id = item.sessionId;
        const seq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq >= 0 ? item.seq : undefined;
        if (seq === undefined && ((tool !== 'session_trace' && tool !== 'reference_sessions') || item.seq !== undefined)) continue;
        const key = `${id}:${seq ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const card = document.createElement('div');
        card.className = 'session-reference';
        const label = document.createElement('strong');
        label.textContent = typeof item.title === 'string' && item.title !== '' ? `Title at lookup: ${item.title}` : 'Session reference';
        const citation = document.createElement('div');
        citation.textContent = seq === undefined ? id : `${id} · Event #${seq} (raw event)`;
        card.append(label, citation);
        const excerpt = typeof item.snippet === 'string' ? item.snippet : item.comment;
        if (typeof excerpt === 'string') {
            const snippet = document.createElement('div');
            snippet.textContent = excerpt;
            card.append(snippet);
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Open Session';
        button.title = 'Open the Session. This does not jump to an event.';
        button.addEventListener('click', () => openSession(id));
        card.append(button);
        result.append(card);
    }
    if (seen.size === 0) return;
    const raw = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Original tool result';
    const text = document.createElement('pre');
    text.textContent = detail;
    raw.append(summary, text);
    result.append(raw);
    return result;
}
