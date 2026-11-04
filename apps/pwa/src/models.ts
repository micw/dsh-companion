import { record } from './protocol';
import { ModelPicker, type ModelPickerHost } from './model-picker';
export type { ModelPickerHost } from './model-picker';

export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
interface Model { id: string; name: string; enabled?: boolean; reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }
export interface ModelCatalog { routableProviders: string[]; groups: { id: string; name: string; models: Model[] }[] }
const text = (v: unknown): string => { if (typeof v !== 'string' || !v.length || v.length > 512 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error('Invalid model metadata'); return v; };
const list = (v: unknown): unknown[] => { if (!Array.isArray(v) || v.length > 512) throw new Error('Invalid model metadata'); return v; };
export function parseSelection(v: unknown): ModelSelection {
  if (!record(v)) throw new Error('Invalid model selection');
  return { provider: text(v.provider), model: text(v.model), ...(v.reasoningEffort === undefined ? {} : { reasoningEffort: text(v.reasoningEffort) }) };
}
export function parseCatalog(v: unknown): ModelCatalog {
  if (!record(v)) throw new Error('Invalid model catalog');
  parseSelection(v.default);
  list(v.failures).forEach(f => { if (!record(f)) throw new Error('Invalid model failure'); text(f.id); text(f.name); text(f.message); });
  const groups = list(v.groups).map(g => {
    if (!record(g)) throw new Error('Invalid model group');
    const models = list(g.models).map(m => {
      if (!record(m) || (m.enabled !== undefined && typeof m.enabled !== 'boolean')) throw new Error('Invalid model');
      let reasoning: Model['reasoning'];
      if (m.reasoning !== undefined) {
        if (!record(m.reasoning)) throw new Error('Invalid reasoning metadata');
        const efforts = list(m.reasoning.efforts).map(e => { if (!record(e)) throw new Error('Invalid effort'); return { id: text(e.id), name: text(e.name) }; });
        if (new Set(efforts.map(e => e.id)).size !== efforts.length) throw new Error('Duplicate effort');
        const defaultEffort = m.reasoning.defaultEffort === undefined ? undefined : text(m.reasoning.defaultEffort);
        if (defaultEffort !== undefined && !efforts.some(e => e.id === defaultEffort)) throw new Error('Invalid default effort');
        reasoning = { efforts, defaultEffort };
      }
      return { id: text(m.id), name: text(m.name), enabled: m.enabled as boolean | undefined, reasoning };
    });
    if (new Set(models.map(m => m.id)).size !== models.length) throw new Error('Duplicate model');
    return { id: text(g.id), name: text(g.name), models };
  });
  if (new Set(groups.map(g => g.id)).size !== groups.length || groups.reduce((n, g) => n + g.models.length, 0) > 4096) throw new Error('Invalid model catalog size');
  return { groups, routableProviders: list(v.routableProviders).map(text) };
}
export function available(c: ModelCatalog | undefined, s: ModelSelection | undefined): boolean {
  const m = c?.groups.find(g => g.id === s?.provider)?.models.find(m => m.id === s?.model);
  return !!s && !!m && m.enabled !== false && !!c?.routableProviders.includes(s.provider) && (s.reasoningEffort === undefined || !!m.reasoning?.efforts.some(e => e.id === s.reasoningEffort));
}
const equal = (a: ModelSelection | undefined, b: ModelSelection) => !!a && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;

/** Canonical metadata is independent of the explicit, unpersisted edit draft. */
export class ModelControls {
  private catalog?: ModelCatalog;
  private canonical?: ModelSelection;
  private choices: ModelSelection[] = [];
  private capable = false;
  private connected = false;
  private channel = false;
  private running = false;
  private compacting = false;
  private readonly = false;
  private problem = '';
  private epoch = 0;
  private revision = 0;
  private pending?: { selection: ModelSelection; revision: number; accepted: boolean };
  private picker?: ModelPicker;
  constructor(private model: HTMLSelectElement, private effort: HTMLSelectElement, private apply: HTMLButtonElement, private label: HTMLElement,
    private request: (selection: ModelSelection) => Promise<unknown>, host?: ModelPickerHost) {
    if (host) this.picker = new ModelPicker(host, model, effort);
    model.onchange = () => { this.renderEfforts(); this.sync(); };
    effort.onchange = () => this.sync();
    apply.onclick = () => void this.submit();
    this.render();
  }
  connection(connected: boolean, channel: boolean) { this.connected = connected; this.channel = channel; if (!channel) this.picker?.close(); this.sync(); }
  reset(detached = true) {
    this.picker?.close();
    if (!detached && this.pending) { this.readonly = true; this.problem = 'Model selection outcome indeterminate. Refresh the connection before retrying; commands are never replayed.'; }
    this.epoch++; this.pending = undefined; this.canonical = undefined; this.running = false; this.compacting = false;
    if (detached) { this.catalog = undefined; this.capable = false; this.readonly = false; this.problem = ''; }
    this.render();
  }
  event(v: unknown) {
    if (!record(v) || !Array.isArray(v.args)) return;
    try {
      switch (v.type) {
        case 'remoteCapabilities': this.capable = record(v.args[0]) && v.args[0].modelSelection === true; break;
        case 'modelCatalog': this.catalog = parseCatalog(v.args[0]); this.render(); break;
        case 'modelSelection': this.canonical = parseSelection(v.args[0]); this.revision++; this.settle(); if (!this.pending) this.render(); break;
        case 'running': if (typeof v.args[0] === 'boolean') this.running = v.args[0]; break;
        case 'compacting': if (typeof v.args[0] === 'boolean') this.compacting = v.args[0]; break;
        case 'reset': this.reset(false); break;
      }
    } catch { this.readonly = true; this.problem = 'Invalid model metadata. Refresh the connection; selection is read-only.'; }
    this.sync();
  }
  private draft(): ModelSelection | undefined {
    const s = this.model.value === '' ? undefined : this.choices[Number(this.model.value)];
    return s ? { ...s, ...(this.effort.value ? { reasoningEffort: this.effort.value } : {}) } : undefined;
  }
  private locked() { return !this.connected || !this.channel || !this.capable || !this.catalog || !this.canonical || this.running || this.compacting || !!this.pending || this.readonly; }
  private sync() {
    this.model.disabled = this.locked(); this.effort.disabled = this.locked() || this.effort.options.length <= 1;
    const draft = this.draft(); this.apply.disabled = this.locked() || !available(this.catalog, draft) || (!!draft && equal(this.canonical, draft));
    const s = this.canonical, g = this.catalog?.groups.find(g => g.id === s?.provider), m = g?.models.find(m => m.id === s?.model);
    this.label.textContent = !this.capable ? 'Runtime update required' : this.pending ? 'Waiting for runtime acceptance and canonical selection…' : !s ? 'Waiting for canonical model selection…' : `Current: ${g?.name ?? s.provider} / ${m?.name ?? s.model}${s.reasoningEffort ? ` · ${s.reasoningEffort}` : ' · Provider default'}${available(this.catalog, s) ? '' : ' — Selection unavailable'}`;
    if (this.readonly) this.label.textContent = `${this.problem} ${this.label.textContent}`;
    const effortName = m?.reasoning?.efforts.find(e => e.id === s?.reasoningEffort)?.name ?? s?.reasoningEffort;
    const current = s ? `${g?.name ?? s.provider} / ${m?.name ?? s.model} · ${effortName ?? 'Provider default'}` : 'Model selection';
    this.picker?.sync(current, this.label.textContent ?? '', !!draft && !equal(s, draft));
  }
  private render() {
    this.choices = []; this.model.replaceChildren();
    const doc = this.model.ownerDocument;
    for (const g of this.catalog?.groups ?? []) {
      const group = doc.createElement('optgroup'); group.label = g.name;
      for (const m of g.models) { const option = doc.createElement('option'); option.value = String(this.choices.length); option.textContent = m.name; option.disabled = !this.catalog?.routableProviders.includes(g.id) || m.enabled === false; this.choices.push({ provider: g.id, model: m.id }); group.append(option); }
      this.model.append(group);
    }
    this.model.selectedIndex = -1;
    const index = this.choices.findIndex(s => s.provider === this.canonical?.provider && s.model === this.canonical?.model);
    if (index >= 0) this.model.value = String(index);
    this.renderEfforts(this.canonical?.reasoningEffort); this.sync();
  }
  private renderEfforts(selected?: string) {
    const s = this.model.value === '' ? undefined : this.choices[Number(this.model.value)], m = this.catalog?.groups.find(g => g.id === s?.provider)?.models.find(m => m.id === s?.model), doc = this.effort.ownerDocument;
    this.effort.replaceChildren();
    const option = doc.createElement('option'); option.value = ''; option.textContent = `Provider default${m?.reasoning?.defaultEffort ? ` (${m.reasoning.efforts.find(e => e.id === m.reasoning?.defaultEffort)?.name})` : ''}`; this.effort.append(option);
    for (const e of m?.reasoning?.efforts ?? []) { const option = doc.createElement('option'); option.value = e.id; option.textContent = e.name; this.effort.append(option); }
    this.effort.value = selected ?? '';
  }
  private settle() { if (this.pending?.accepted && this.revision > this.pending.revision && equal(this.canonical, this.pending.selection)) { this.pending = undefined; this.render(); this.picker?.close(); } }
  private async submit() {
    const selection = this.draft(); if (this.locked() || !available(this.catalog, selection) || !selection || equal(this.canonical, selection)) return;
    const epoch = this.epoch; this.pending = { selection, revision: this.revision, accepted: false }; this.sync();
    try {
      const result = await this.request(selection); if (epoch !== this.epoch) return;
      if (!record(result) || result.accepted !== true) throw new Error('Indeterminate');
      if (this.pending) this.pending.accepted = true; this.settle(); this.sync();
    } catch { if (epoch !== this.epoch) return; this.pending = undefined; this.readonly = true; this.problem = 'Model selection outcome indeterminate. Refresh the connection before retrying; commands are never replayed.'; this.render(); }
  }
}
