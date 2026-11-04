import { validId, publicAddress } from './config.js';
export interface AttentionConfig { url?: string; token?: string; timeoutMs?: number; maxEntries?: number; ttlMs?: number }
export interface AttentionFrame { type: 'attention'; eventId: string; sessionId: string; kind: 'completed' | 'failed' | 'approval-required'; summary?: string }
export function validAttention(value: Record<string, unknown>): value is Record<string, unknown> & AttentionFrame {
  return value.type === 'attention' && Object.keys(value).every(key => ['type', 'eventId', 'sessionId', 'kind', 'summary'].includes(key)) && validId(value.eventId) && validId(value.sessionId) && ['completed', 'failed', 'approval-required'].includes(value.kind as string) && (value.summary === undefined || (typeof value.summary === 'string' && Buffer.byteLength(value.summary) <= 512));
}
export function createAttentionPublisher(config: AttentionConfig, publicUrl: string, fetcher: typeof fetch = fetch) {
  const publicBase = publicAddress(publicUrl);
  if (config.url) {
    const target = publicAddress(config.url);
    if (target.pathname === '/' || target.pathname.split('/').length !== 2) throw new Error('ntfy URL must identify a single topic');
  }
  if (config.token !== undefined && (!config.token || Buffer.byteLength(config.token) > 4096 || /[\r\n\x00-\x20\x7f]/.test(config.token))) throw new Error('Invalid ntfy token');
  for (const value of [config.timeoutMs, config.maxEntries, config.ttlMs]) if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid ntfy limit');
  const seen = new Map<string, number>();
  const active = new Set<AbortController>();
  let closed = false;
  let publishCount = 0, publishWindow = Date.now();
  const labels = { completed: 'Session completed', failed: 'Session failed', 'approval-required': 'Approval required' };
  return {
    async publish(runtimeId: string, frame: AttentionFrame): Promise<void> {
      if (!config.url || closed || !validId(runtimeId) || !validAttention(frame as unknown as Record<string, unknown>)) return;
      const now = Date.now();
      for (const [key, until] of seen) if (until <= now) seen.delete(key);
      const key = runtimeId + ':' + frame.eventId;
      if (now - publishWindow >= 60000) { publishWindow = now; publishCount = 0; }
      if (seen.has(key) || active.size >= 8 || publishCount >= 60) return;
      publishCount++;
      if (seen.size >= (config.maxEntries ?? 4096)) seen.delete(seen.keys().next().value!);
      seen.set(key, now + (config.ttlMs ?? 3600000));
      // Summaries are validated but intentionally not forwarded: model text may contain secrets.
      const text = `DSH Companion: ${labels[frame.kind]}.`;
      const click = new URL(publicBase.pathname.replace(/\/$/, '') + '/', publicBase.origin);
      click.searchParams.set('runtime', runtimeId); click.searchParams.set('session', frame.sessionId);
      const controller = new AbortController(); active.add(controller);
      const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 3000); timeout.unref();
      try {
        const response = await fetcher(config.url, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: labels[frame.kind], Click: click.href, ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) }, body: text });
        await response.body?.cancel();
      } catch { /* Optional notifications never affect routing and are never retried. */ }
      finally { clearTimeout(timeout); active.delete(controller); }
    },
    close() { closed = true; for (const controller of active) controller.abort(); seen.clear(); }
  };
}
