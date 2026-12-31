import { validCostCoverage } from './contracts';
import { steeringFirst } from './queue';

/** Browser-only projections of canonical sink metadata. No backend actions or local authority. */
const UNAVAILABLE = 'Unavailable';
const MAX_ITEMS = 100;
const MAX_TEXT = 16_000;
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.slice(0, MAX_TEXT) : undefined;
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function numeric(value: unknown): string { return number(value)?.toLocaleString('en-US') ?? UNAVAILABLE; }
function money(value: unknown): string | undefined {
  const v = record(value);
  const currency = text(v?.currency);
  const nanos = number(v?.nanos);
  return currency && /^[A-Z]{3,12}$/.test(currency) && nanos !== undefined && Number.isSafeInteger(nanos) && !Object.is(nanos, -0)
    ? `${currency} ${nanos / 1e9}` : undefined;
}

/** A read-only disclosure; only explicit sink fields enter the DOM. */
export class SessionInsights {
  private readonly details: HTMLDetailsElement;
  private readonly rows = new Map<string, HTMLElement>();
  private disposed = false;
  constructor(root: HTMLElement) {
    const doc = root.ownerDocument;
    this.details = doc.createElement('details');
    this.details.className = 'session-insights';
    const summary = doc.createElement('summary'); summary.textContent = 'Session info';
    const dl = doc.createElement('dl'); dl.setAttribute('aria-label', 'Session information');
    for (const label of ['Model', 'Permissions', 'Context', 'Session cost', 'Provider accounts']) {
      const dt = doc.createElement('dt'); dt.textContent = label;
      const dd = doc.createElement('dd'); dd.style.whiteSpace = 'pre-wrap'; this.rows.set(label, dd); dl.append(dt, dd);
    }
    this.details.append(summary, dl); root.append(this.details); this.reset();
  }
  private set(label: string, value: string | undefined): void { this.rows.get(label)!.textContent = value || UNAVAILABLE; }
  event(event: unknown): void {
    if (this.disposed) return;
    const e = record(event);
    if (!e || typeof e.type !== 'string') return;
    const value = Array.isArray(e.args) ? e.args[0] : undefined;
    const v = record(value);
    switch (e.type) {
      case 'modelSelection': {
        const provider = text(v?.provider); const model = text(v?.model); const effort = text(v?.reasoningEffort);
        this.set('Model', provider && model ? `${provider}/${model}${effort ? ` · Reasoning: ${effort}` : ''}` : undefined); break;
      }
      case 'permissionSelection': {
        const id = text(v?.currentValue);
        const option = Array.isArray(v?.options) ? v.options.map(record).find(o => o?.value === id) : undefined;
        this.set('Permissions', id ? `${text(option?.name) ?? id}${text(option?.name) ? ` (${id})` : ''}` : undefined); break;
      }
      case 'contextPressure': {
        this.set('Context', v ? `Current estimate: ${numeric(v.pressureTokens)} tokens; projected: ${numeric(v.projectedTokens)} tokens; limit: ${numeric(v.contextWindow)} tokens` : undefined); break;
      }
      case 'sessionCost': {
        if (!v || !validCostCoverage(v) || v.callCoverage) { this.set('Session cost', undefined); break; }
        const totals = Array.isArray(v.totals) ? v.totals.slice(0, MAX_ITEMS).map(money).filter(Boolean) : [];
        const { coverage } = v;
        const partial = !coverage || coverage.unaccountedTurns > 0 || !!coverage.partiallyAccountedTurns;
        const lines = totals.length ? [partial ? `Known subtotal: ≥${totals.join(' known; ≥')} known` : `Total: ${totals.join(' + ')}`] : [UNAVAILABLE];
        if (coverage) {
          const counts = [`Accounted turns: ${numeric(coverage.accountedTurns)}`];
          if (coverage.partiallyAccountedTurns !== undefined) counts.push(`partially accounted turns: ${numeric(coverage.partiallyAccountedTurns)}`);
          counts.push(`unaccounted turns: ${numeric(coverage.unaccountedTurns)}`);
          lines.push(counts.join('; '));
        }
        if (Array.isArray(v?.breakdown)) for (const item of v.breakdown.slice(0, MAX_ITEMS)) {
          const b = record(item); const amount = money(b);
          if (amount && typeof b?.kind === 'string' && ['reported', 'estimated', 'virtual'].includes(b.kind)) {
            const calls = typeof b.calls === 'number' && Number.isSafeInteger(b.calls) && b.calls > 0 ? ` · ${numeric(b.calls)} call${b.calls === 1 ? '' : 's'}` : '';
            lines.push(`${b.kind}${calls}: ${amount}`);
          }
        }
        this.set('Session cost', lines.join('\n')); break;
      }
      case 'providerAccounts': {
        const lines: string[] = [];
        if (Array.isArray(value)) for (const item of value.slice(0, MAX_ITEMS)) {
          const a = record(item); const provider = text(a?.provider); if (!provider) continue;
          const status = ['ready', 'stale', 'unavailable'].includes(String(a?.status)) ? String(a!.status) : UNAVAILABLE;
          const account = record(a?.value); const plan = record(account?.plan); const credits = record(account?.credits);
          const fields = [`${provider}: ${status}`];
          if (account?.accountStatus === 'authentication-required') fields.push('Authentication required');
          if (plan) fields.push(`Plan: ${text(plan.name) ?? text(plan.id) ?? UNAVAILABLE}`);
          if (credits) {
            fields.push(`Credits: ${text(credits.balance) ?? UNAVAILABLE}`);
            if (credits.unlimited === true) fields.push('Unlimited');
            if (credits.hasCredits === false) fields.push('No credits available');
            if (credits.overageLimitReached === true) fields.push('Overage limit reached');
          }
          lines.push(fields.join(' · '));
        }
        this.set('Provider accounts', lines.join('\n')); break;
      }
      case 'reset': this.reset(); break;
      // Catalog defaults are not the session's current route. Unknown metadata is ignored.
    }
  }
  reset(): void { if (!this.disposed) for (const row of this.rows.values()) row.textContent = UNAVAILABLE; }
  dispose(): void { this.disposed = true; this.rows.clear(); this.details.remove(); }
}

/** Canonical queue snapshots with stable rows; attachments are names, never fetched images. */
export class ReadonlyQueue {
  private readonly section: HTMLElement;
  private readonly list: HTMLOListElement;
  private readonly rows = new Map<string, HTMLLIElement>();
  private disposed = false;
  constructor(root: HTMLElement) {
    const doc = root.ownerDocument;
    this.section = doc.createElement('section'); this.section.className = 'readonly-queue'; this.section.setAttribute('aria-label', 'Pending messages');
    const title = doc.createElement('h2'); title.textContent = 'Pending messages';
    this.list = doc.createElement('ol'); this.section.append(title, this.list); this.section.hidden = true; root.append(this.section);
  }
  update(items: unknown[], suppressedIds: ReadonlySet<string> = new Set()): void {
    if (this.disposed || !Array.isArray(items)) return;
    const accepted = new Set<string>(); let index = 0;
    for (const item of steeringFirst(items.slice(0, MAX_ITEMS), item => {
      const value = record(item);
      return value?.sourceKind === 'user' && value.placement === 'steering';
    })) {
      const v = record(item); const id = text(v?.id);
      if (!id || suppressedIds.has(id) || accepted.has(id)) continue;
      const source = text(v?.sourceKind);
      if (!source || !['user', 'agent-message', 'subagent-settled', 'other'].includes(source)) continue;
      const placement = ['queued', 'steering', 'context'].includes(String(v?.placement)) ? String(v!.placement) : UNAVAILABLE;
      const label = text(v?.contextLabel);
      const body = typeof v?.text === 'string' ? v.text.slice(0, MAX_TEXT) : UNAVAILABLE;
      const images = Array.isArray(v?.images) ? v.images.slice(0, MAX_ITEMS).map((image, i) => text(record(image)?.name) ?? `Image ${i + 1}`) : [];
      const content = `${placement === 'queued' ? 'Queued' : placement === 'steering' ? 'Steering' : placement === 'context' ? 'Context' : placement} · ${source}${label ? ` · ${label}` : ''}\n${body}${images.length ? `\nAttachments (not loaded): ${images.join(', ')}` : ''}`;
      let row = this.rows.get(id);
      if (!row) { row = this.list.ownerDocument.createElement('li'); row.dataset.itemId = id; row.style.whiteSpace = 'pre-wrap'; this.rows.set(id, row); }
      if (row.textContent !== content) row.textContent = content;
      const current = this.list.children[index]; if (current !== row) this.list.insertBefore(row, current ?? null);
      accepted.add(id); index++;
    }
    for (const [id, row] of this.rows) if (!accepted.has(id)) { row.remove(); this.rows.delete(id); }
    this.section.hidden = accepted.size === 0;
  }
  reset(): void { if (!this.disposed) { this.rows.clear(); this.list.replaceChildren(); this.section.hidden = true; } }
  dispose(): void { this.disposed = true; this.rows.clear(); this.section.remove(); }
}
