import { validCostCoverage } from './contracts';

/** Browser-only turn statistics. Wire values are projected onto an allowlist;
 * model text and arbitrary metadata are never interpreted as HTML. */
type RecordValue = Record<string, unknown>;
type Row = [string, string];
type Amount = { currency: string; nanos: number };
const integers = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
let nextId = 0;
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value);
const entries = (value: unknown): unknown[] => Array.isArray(value) ? value.slice(0, 100) : [];
// These fields contain public route/source/tariff names, not raw provider payloads.
const names = (value: unknown): string => entries(value).filter((item): item is string => typeof item === 'string').map(item => item.slice(0, 256)).join(', ');
function amount(value: unknown): Amount | undefined {
  const item = record(value);
  return typeof item.currency === 'string' && /^[A-Z]{3,12}$/.test(item.currency) && count(item.nanos) && !Object.is(item.nanos, -0)
    ? { currency: item.currency, nanos: item.nanos } : undefined;
}
function kind(value: unknown): string | undefined {
  return value === 'reported' ? 'Reported' : value === 'estimated' ? 'Estimated' : value === 'virtual' ? 'Virtual' : undefined;
}
/** Compact labels preserve the editor's three decimals below 0.1; panels retain
 * nano-scale precision so a tiny known cost is not silently presented as zero. */
function money(value: Amount, compact = false): string {
  const units = value.nanos / 1_000_000_000;
  const digits = compact ? (units < 0.1 ? 3 : 4) : 9;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency', currency: value.currency,
      minimumFractionDigits: compact && units < 0.1 ? 3 : units === 0 ? 2 : units < 0.01 ? Math.min(4, digits) : 2,
      maximumFractionDigits: digits,
    }).format(units);
  } catch { return `${units.toFixed(digits)} ${value.currency}`; }
}
function duration(value: number): string {
  const seconds = value / 1000;
  return seconds < 60 ? `${seconds.toFixed(seconds < 10 ? 1 : 0)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}
function compactTokens(value: number): string {
  return value < 1000 ? String(Math.round(value)) : value < 1_000_000 ? `${Math.round(value / 1000)}K` : `${(value / 1_000_000).toFixed(1)}M`;
}
function statIcon(document: Document, key: string): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('stat-icon'); svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  if (key === 'usage') path.setAttribute('d', 'M2.5 3.5C2.5 2.1 4.9 1 8 1s5.5 1.1 5.5 2.5v9C13.5 13.9 11.1 15 8 15s-5.5-1.1-5.5-2.5v-9Zm1 0C3.5 4.2 5.3 5 8 5s4.5-.8 4.5-1.5S10.7 2 8 2s-4.5.8-4.5 1.5Zm0 3v2C3.5 9.2 5.3 10 8 10s4.5-.8 4.5-1.5v-2C11.5 7.2 9.9 8 8 8s-3.5-.8-4.5-1.5Zm9 4C11.5 11.2 9.9 12 8 12s-3.5-.8-4.5-1.5v2C3.5 13.2 5.3 14 8 14s4.5-.8 4.5-1.5v-2Z');
  else if (key === 'cost') path.setAttribute('d', 'M2.5 5C2.5 3.9 4.9 3 8 3s5.5.9 5.5 2v6c0 1.1-2.4 2-5.5 2s-5.5-.9-5.5-2V5Zm1 0c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1S10.9 4 8 4s-4.5.6-4.5 1Zm0 2v1c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1V7c-1 .6-2.7 1-4.5 1s-3.5-.4-4.5-1Zm0 3v1c0 .4 1.6 1 4.5 1s4.5-.6 4.5-1v-1c-1 .6-2.7 1-4.5 1s-3.5-.4-4.5-1Z');
  else {
    const circle = document.createElementNS(ns, 'circle');
    for (const [name, value] of Object.entries({cx:'8',cy:'8',r:'6',fill:'none',stroke:'currentColor','stroke-width':'1.3'})) circle.setAttribute(name, value);
    svg.append(circle); path.setAttribute('d', 'M8 4.5V8l2.5 1.5');
    for (const [name, value] of Object.entries({fill:'none',stroke:'currentColor','stroke-width':'1.3','stroke-linecap':'round'})) path.setAttribute(name, value);
  }
  svg.append(path); return svg;
}
function rows(document: Document, panel: HTMLElement, values: Row[]): void {
  const list = document.createElement('dl');
  for (const [label, value] of values) {
    const term = document.createElement('dt'); term.textContent = label;
    const description = document.createElement('dd'); description.textContent = value;
    list.append(term, description);
  }
  panel.append(list);
}
/** Open disclosures own temporary outside-click listeners, released on close,
 * update or removal so detached turns never retain document listeners. */
const dismissals = new WeakMap<HTMLElement, () => void>();
function watchDismissal(root: HTMLElement): void {
  dismissals.get(root)?.();
  if (!root.querySelector('[aria-expanded="true"]') || !root.isConnected) return;
  const document = root.ownerDocument;
  const cleanup = () => {
    document.removeEventListener('click', outside);
    observer?.disconnect(); dismissals.delete(root);
  };
  const outside = (event: Event) => {
    if (event.composedPath().includes(root)) return;
    for (const button of root.querySelectorAll<HTMLButtonElement>('[aria-expanded="true"]')) {
      button.setAttribute('aria-expanded', 'false');
      const panel = button.nextElementSibling as HTMLElement | null; if (panel) panel.hidden = true;
    }
    cleanup();
  };
  const Observer = document.defaultView?.MutationObserver;
  const observer = Observer ? new Observer(() => { if (!root.isConnected) cleanup(); }) : undefined;
  observer?.observe(document, { childList: true, subtree: true });
  document.addEventListener('click', outside); dismissals.set(root, cleanup);
}
function control(document: Document, root: HTMLElement, key: string, label: string, title: string, values: Row[], open: boolean, id?: string, valueText = label): void {
  const wrapper = document.createElement('div'); wrapper.className = 'stat-control'; wrapper.dataset.stat = key;
  const button = document.createElement('button'); button.type = 'button'; button.className = 'stat-trigger';
  const text = document.createElement('span'); text.textContent = label;
  button.append(statIcon(document, key), text); button.setAttribute('aria-label', title);
  const panel = document.createElement('div'); panel.className = 'stat-panel'; panel.id = id ?? `turn-stat-${++nextId}`;
  panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', title);
  button.setAttribute('aria-controls', panel.id);
  const setOpen = (value: boolean) => { button.setAttribute('aria-expanded', String(value)); panel.hidden = !value; };
  setOpen(open);
  button.addEventListener('click', () => { setOpen(panel.hidden); watchDismissal(root); });
  wrapper.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) { event.preventDefault(); event.stopPropagation(); setOpen(false); watchDismissal(root); button.focus(); }
  });
  const heading = document.createElement('div'); heading.className = 'stat-title';
  const headingLabel = document.createElement('span'); headingLabel.textContent = title;
  const headingValue = document.createElement('strong'); headingValue.textContent = valueText;
  heading.append(headingLabel, headingValue);
  panel.append(heading); rows(document, panel, values); wrapper.append(button, panel); root.append(wrapper);
}
function usageRows(usage: RecordValue): Row[] {
  const result: Row[] = [];
  const routeNames = names(usage.routes); if (routeNames) result.push(['Provider / model', routeNames]);
  for (const [key, label] of [
    ['totalTokens', 'Total'], ['uncachedInputTokens', 'Uncached input'], ['cacheReadTokens', 'Cached input'],
    ['cacheWriteTokens', 'Cache write'], ['outputTokens', 'Output'], ['reasoningTokens', 'Reasoning'],
  ]) if (count(usage[key])) result.push([label, `${integers.format(usage[key])} tok`]);
  if (count(usage.totalTokens) && count(usage.outputTokens) && count(usage.cacheReadTokens)) {
    const prompt = usage.totalTokens - usage.outputTokens;
    if (prompt > 0 && usage.cacheReadTokens <= prompt) result.push(['Cache hit', `${(usage.cacheReadTokens / prompt * 100).toFixed(1)}%`]);
  }
  return result;
}
function costData(value: unknown): { label: string; rows: Row[] } | undefined {
  const cost = record(value);
  const totals = entries(cost.totals).map(amount).filter((item): item is Amount => item !== undefined);
  const breakdown = entries(cost.breakdown).map(record).filter(item => amount(item) && kind(item.kind) && count(item.calls));
  const details = entries(cost.details).map(record).filter(item => amount(item) && kind(item.kind) && count(item.calls) && (item.scope === 'call' || item.scope === 'turn'));
  if (!totals.length && !breakdown.length && !details.length) return undefined;
  if (!validCostCoverage(cost)) return undefined;
  const { coverage, callCoverage } = cost;
  const incomplete = !!callCoverage || !!coverage?.partiallyAccountedTurns || !!coverage?.unaccountedTurns;
  // Never round a lower bound upward, even in a compact label.
  const first = totals[0];
  const unit = first && first.nanos < 100_000_000 ? 1_000_000 : 100_000;
  const compact = first && incomplete ? { ...first, nanos: first.nanos - first.nanos % unit } : first;
  let label = totals.length === 1 ? money(compact, true) : totals.length ? `${totals.length} currencies` : 'Known cost details';
  const kinds = new Set(breakdown.map(item => item.kind));
  if (totals.length !== 1) { if (incomplete) label += ' · known subtotal'; }
  else if (incomplete) label = `≥${label} known`;
  else if (kinds.size > 1) label = `Σ ${label}`;
  else if (kinds.has('estimated')) label = `~${label}`;
  else if (kinds.has('virtual')) label = `${label} equivalent`;
  const result: Row[] = totals.map(total => [
    `${incomplete ? 'Known subtotal' : 'Total'} (${total.currency})`, incomplete ? `≥${money(total)} known` : money(total),
  ]);
  if (callCoverage) {
    result.push(['Accounted calls', integers.format(callCoverage.accountedCalls)]);
    result.push(['Unaccounted calls', integers.format(callCoverage.unaccountedCalls)]);
  }
  if (coverage) {
    result.push(['Accounted turns', integers.format(coverage.accountedTurns)]);
    if (coverage.partiallyAccountedTurns !== undefined) result.push(['Partially accounted turns', integers.format(coverage.partiallyAccountedTurns)]);
    result.push(['Unaccounted turns', integers.format(coverage.unaccountedTurns)]);
  }
  for (const bucket of breakdown) {
    const calls = `${integers.format(bucket.calls as number)} call${bucket.calls === 1 ? '' : 's'}`;
    result.push([`${kind(bucket.kind)} · ${calls}${incomplete ? ` (${bucket.currency})` : ''}`, money(amount(bucket)!)]);
  }
  for (const detail of details) {
    result.push([`${kind(detail.kind)} detail (${detail.currency})`, money(amount(detail)!)]);
    result.push(['Coverage', detail.scope === 'turn' ? 'Complete turn snapshot' : 'Model call']);
    result.push(['Calls', integers.format(detail.calls as number)]);
    for (const [key, label] of [['routes', 'Provider / model'], ['sources', 'Source'], ['tariffVersions', 'Tariff']]) {
      const text = names(detail[key]); if (text) result.push([label, text]);
    }
    const components = record(detail.components);
    for (const [key, label] of [['inputNanos', 'Input'], ['outputNanos', 'Output'], ['cacheReadNanos', 'Cache read'], ['cacheWriteNanos', 'Cache write']]) {
      if (count(components[key])) result.push([label, money({ currency: detail.currency as string, nanos: components[key] })]);
    }
  }
  return { label, rows: result };
}

/** Create a footer with separate independently toggled usage, cost and timing
 * panels. No host capability or transport is required. */
export function renderTurnSummary(document: Document, summary: unknown): HTMLElement {
  const footer = document.createElement('div'); footer.className = 'turn-footer turn-summary-footer';
  return updateTurnSummary(footer, summary);
}

/** Update only the owned footer, preserving each panel's disclosure state and
 * trigger focus. Adjacent host-owned actions (such as fork) stay untouched. */
export function updateTurnSummary(existing: HTMLElement, summary: unknown): HTMLElement {
  const document = existing.ownerDocument;
  const open = new Set<string>(); const ids = new Map<string, string>(); let focused: string | undefined;
  for (const wrapper of existing.querySelectorAll<HTMLElement>('.stat-control')) {
    const panel = wrapper.querySelector<HTMLElement>('.stat-panel'); if (panel) ids.set(wrapper.dataset.stat!, panel.id);
    if (wrapper.querySelector('[aria-expanded="true"]')) open.add(wrapper.dataset.stat!);
    if (wrapper.contains(document.activeElement)) focused = wrapper.dataset.stat;
  }
  dismissals.get(existing)?.();
  existing.replaceChildren();
  const data = record(summary), usage = record(data.usage), usageValues = usageRows(usage);
  if (data.usage !== null && typeof data.usage === 'object' && !Array.isArray(data.usage)) control(document, existing, 'usage', count(usage.totalTokens) ? `Usage ${compactTokens(usage.totalTokens)} tok` : 'Usage', 'Turn usage', usageValues.length ? usageValues : [['Usage', 'Not available']], open.has('usage'), ids.get('usage'), count(usage.totalTokens) ? `${integers.format(usage.totalTokens)} tok` : 'Not available');
  const cost = costData(data.cost);
  if (cost) control(document, existing, 'cost', cost.label, 'Turn cost', cost.rows, open.has('cost'), ids.get('cost'));
  const timing: Row[] = [];
  if (finite(data.runMs)) timing.push(['Duration', duration(data.runMs)]);
  if (finite(data.ttftMs)) timing.push(['TTFT', duration(data.ttftMs)]);
  if (finite(data.tokensPerSecond)) timing.push(['Speed', `${data.tokensPerSecond.toFixed(1)} tok/s`]);
  control(document, existing, 'timing', finite(data.runMs) ? `Ran for ${duration(data.runMs)}` : 'Ran for —', 'Turn time', timing.length ? timing : [['Run time', 'Not available']], open.has('timing'), ids.get('timing'), finite(data.runMs) ? duration(data.runMs) : 'Not available');
  if (finite(data.completedAt)) {
    const date = new Date(data.completedAt);
    if (Number.isFinite(date.getTime())) {
      const clock = document.createElement('time'); clock.className = 'turn-footer-clock';
      clock.dateTime = date.toISOString(); clock.title = `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date)}\n${date.toISOString()}`;
      clock.textContent = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      clock.setAttribute('aria-label', `Completed at ${clock.title}`); existing.append(clock);
    }
  }
  if (focused) existing.querySelector<HTMLButtonElement>(`[data-stat="${focused}"] button`)?.focus();
  watchDismissal(existing);
  return existing;
}
