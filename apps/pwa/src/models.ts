import { record } from './protocol';
import { ModelPicker, type ModelPickerHost } from './model-picker';
export type { ModelPickerHost } from './model-picker';

export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
interface NamedValue { id: string; name: string }
interface ModelOption extends NamedValue { defaultValue: string; values: NamedValue[] }
interface OptionSelection { model: string; values: Readonly<Record<string, string>> }
type ModelPreference = Omit<ModelSelection, 'provider'>;
interface Model { preference?: ModelPreference; options?: ModelOption[]; optionSelections?: OptionSelection[]; id: string; name: string; enabled?: boolean; reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }
export interface ModelCatalog { routableProviders: string[]; groups: { id: string; name: string; models: Model[] }[] }
const text = (v: unknown): string => { if (typeof v !== 'string' || !v.length || v.length > 512 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error('Invalid model metadata'); return v; };
const list = (v: unknown): unknown[] => { if (!Array.isArray(v) || v.length > 512) throw new Error('Invalid model metadata'); return v; };
function parseOptions(m: Record<string, unknown>, id: string): Pick<Model, 'options' | 'optionSelections'> {
  if (m.options === undefined && m.optionSelections === undefined) return {};
  const options = list(m.options).map(o => {
    if (!record(o)) throw new Error('Invalid model option');
    const values = list(o.values).map(v => {
      if (!record(v)) throw new Error('Invalid model option value');
      return { id: text(v.id), name: text(v.name) };
    });
    const defaultValue = text(o.defaultValue);
    if (new Set(values.map(v => v.id)).size !== values.length || !values.some(v => v.id === defaultValue)) throw new Error('Invalid model option values');
    return { id: text(o.id), name: text(o.name), defaultValue, values };
  });
  if (!options.length || new Set(options.map(o => o.id)).size !== options.length) throw new Error('Invalid model options');
  const combinations = new Set<string>();
  const optionSelections = list(m.optionSelections).map(s => {
    if (!record(s) || !record(s.values)) throw new Error('Invalid option selection');
    const entries = Object.entries(s.values);
    if (entries.length !== options.length) throw new Error('Invalid option combination');
    const values = Object.fromEntries(entries.map(([key, value]) => [text(key), text(value)]));
    if (options.some(o => !Object.hasOwn(values, o.id) || !o.values.some(v => v.id === values[o.id]))) throw new Error('Invalid option combination');
    const key = JSON.stringify(options.map(o => values[o.id]));
    if (combinations.has(key)) throw new Error('Duplicate option combination');
    combinations.add(key);
    return { model: text(s.model), values };
  });
  if (new Set(optionSelections.map(s => s.model)).size !== optionSelections.length ||
    !optionSelections.some(s => options.every(o => s.values[o.id] === o.defaultValue)) ||
    optionSelections.some(s => s.model === id && options.some(o => s.values[o.id] !== o.defaultValue))) throw new Error('Invalid option selection routes');
  return { options, optionSelections };
}
function parsePreference(v: unknown, model: Model): ModelPreference {
  if (!record(v)) throw new Error('Invalid model preference');
  const route = text(v.model);
  if (model.optionSelections ? !model.optionSelections.some(o => o.model === route) : route !== model.id) throw new Error('Invalid preference route');
  if (v.reasoningEffort === undefined) return { model: route };
  const reasoningEffort = text(v.reasoningEffort);
  if (!model.reasoning?.efforts.some(e => e.id === reasoningEffort)) throw new Error('Invalid preference effort');
  return { model: route, reasoningEffort };
}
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
      const id = text(m.id);
      const model: Model = { id, name: text(m.name), enabled: m.enabled as boolean | undefined, reasoning, ...parseOptions(m, id) };
      if (m.preference !== undefined) model.preference = parsePreference(m.preference, model);
      return model;
    });
    const routes = new Set<string>();
    for (const model of models) for (const route of new Set([model.id, ...(model.optionSelections?.map(s => s.model) ?? [])])) {
      if (routes.has(route)) throw new Error('Duplicate model route');
      routes.add(route);
    }
    return { id: text(g.id), name: text(g.name), models };
  });
  if (new Set(groups.map(g => g.id)).size !== groups.length || groups.reduce((n, g) => n + g.models.length, 0) > 4096) throw new Error('Invalid model catalog size');
  return { groups, routableProviders: list(v.routableProviders).map(text) };
}
const matchesModel = (m: Model, id: string | undefined) => m.id === id || m.optionSelections?.some(s => s.model === id);
const defaultSelection = (m: Model | undefined) => m?.optionSelections?.find(s => m.options?.every(o => s.values[o.id] === o.defaultValue));
export function available(c: ModelCatalog | undefined, s: ModelSelection | undefined): boolean {
  const m = c?.groups.find(g => g.id === s?.provider)?.models.find(m => matchesModel(m, s?.model));
  return !!s && !!m && m.enabled !== false && !!c?.routableProviders.includes(s.provider) && (s.reasoningEffort === undefined || !!m.reasoning?.efforts.some(e => e.id === s.reasoningEffort));
}
const equal = (a: ModelSelection | undefined, b: ModelSelection) => !!a && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;

function modifiers(m: Model | undefined, s: ModelPreference | undefined) {
  const optionSelection = m?.optionSelections?.find(o => o.model === s?.model) ?? defaultSelection(m);
  const options = m?.options?.flatMap(o => {
    const value = o.values.find(v => v.id === optionSelection?.values[o.id]);
    return value ? [{ name: o.name, value: value.name, isDefault: value.id === o.defaultValue }] : [];
  }) ?? [];
  const effortName = m?.reasoning?.efforts.find(e => e.id === s?.reasoningEffort)?.name ?? s?.reasoningEffort;
  const nonDefaults = options.filter(o => !o.isDefault).map(o => o.value);
  if (effortName && s?.reasoningEffort !== m?.reasoning?.defaultEffort) nonDefaults.unshift(effortName);
  return { nonDefaults, effortName, options };
}

/** Canonical metadata is independent of the explicit, unpersisted edit draft. */
export class ModelControls {
  private catalog?: ModelCatalog;
  private canonical?: ModelSelection;
  private choices: { provider: string; model: Model; initial?: ModelPreference }[] = [];
  private optionDraft?: OptionSelection;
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
    if (host) this.picker = new ModelPicker(host, model, effort, () => {
      if (!this.locked()) this.loadDraft(undefined);
    });
    model.onchange = () => this.loadDraft(this.choice()?.initial);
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
        case 'modelSelection': this.canonical = parseSelection(v.args[0]); this.revision++; if (!this.settle()) this.render(); break;
        case 'running': if (typeof v.args[0] === 'boolean') this.running = v.args[0]; break;
        case 'compacting': if (typeof v.args[0] === 'boolean') this.compacting = v.args[0]; break;
        case 'reset': this.reset(false); break;
      }
    } catch { this.readonly = true; this.problem = 'Invalid model metadata. Refresh the connection; selection is read-only.'; }
    this.sync();
  }
  private choice() { return this.model.value === '' ? undefined : this.choices[Number(this.model.value)]; }
  private draft(): ModelSelection | undefined {
    const s = this.choice();
    if (!s) return undefined;
    const canonicalBase = this.canonical?.provider === s.provider && this.canonical.model === s.model.id;
    const model = canonicalBase && this.optionDraft === defaultSelection(s.model) ? s.model.id : (this.optionDraft?.model ?? s.model.id);
    return { provider: s.provider, model, ...(this.effort.value ? { reasoningEffort: this.effort.value } : {}) };
  }
  private chooseOption(id: string, value: string) {
    const model = this.choice()?.model;
    if (this.locked() || !model?.optionSelections || !this.optionDraft) return;
    // A sparse catalog can require other choices to change as well. Preserve as many as possible.
    let next: OptionSelection | undefined, distance = Infinity;
    for (const s of model.optionSelections) {
      if (s.values[id] !== value) continue;
      const changes = model.options!.filter(o => s.values[o.id] !== this.optionDraft!.values[o.id]).length;
      if (changes < distance) { next = s; distance = changes; }
    }
    if (next) { this.optionDraft = next; this.sync(); }
  }
  private locked() { return !this.connected || !this.channel || !this.capable || !this.catalog || !this.canonical || this.running || this.compacting || !!this.pending || this.readonly; }
  private sync() {
    this.model.disabled = this.locked(); this.effort.disabled = this.locked() || this.effort.options.length <= 1;
    const draft = this.draft(); this.apply.disabled = this.locked() || !available(this.catalog, draft) || (!!draft && equal(this.canonical, draft));
    const s = this.canonical, g = this.catalog?.groups.find(g => g.id === s?.provider), m = g?.models.find(m => matchesModel(m, s?.model));
    const { nonDefaults, effortName, options } = modifiers(m, s);
    const base = s ? `${g?.name ?? s.provider} / ${m?.name ?? s.model}` : 'Model selection';
    const current = [base, ...nonDefaults].join(' · ');
    const details = [base, effortName ?? 'Provider default', ...options.map(o => `${o.name}: ${o.value}`)].join(' · ');
    this.label.textContent = !this.capable ? 'Runtime update required' : this.pending ? 'Waiting for runtime acceptance and canonical selection…' : !s ? 'Waiting for canonical model selection…' : `Current: ${details}${available(this.catalog, s) ? '' : ' — Selection unavailable'}`;
    if (this.readonly) this.label.textContent = `${this.problem} ${this.label.textContent}`;
    const model = this.choice()?.model;
    const canReset = !!model && (this.optionDraft !== defaultSelection(model) || !!this.effort.value);
    this.picker?.sync(current, this.label.textContent ?? '', !!draft && !equal(s, draft), canReset, model?.options?.map(o => ({
      id: o.id, name: o.name, values: o.values.map(v => ({ ...v,
        selected: v.id === this.optionDraft?.values[o.id],
        disabled: this.locked() || !model.optionSelections?.some(s => s.values[o.id] === v.id),
        choose: () => this.chooseOption(o.id, v.id),
      })),
    })) ?? []);
  }
  private render() {
    this.choices = []; this.model.replaceChildren();
    const doc = this.model.ownerDocument;
    for (const g of this.catalog?.groups ?? []) {
      const group = doc.createElement('optgroup'); group.label = g.name;
      for (const m of g.models) {
        const initial = this.canonical?.provider === g.id && matchesModel(m, this.canonical.model) ? this.canonical : m.preference;
        const option = doc.createElement('option'); option.value = String(this.choices.length);
        option.textContent = initial ? [m.name, ...modifiers(m, initial).nonDefaults].join(' · ') : m.name;
        option.disabled = !this.catalog?.routableProviders.includes(g.id) || m.enabled === false;
        this.choices.push({ provider: g.id, model: m, initial }); group.append(option);
      }
      this.model.append(group);
    }
    this.model.selectedIndex = -1;
    // A catalog refresh during Apply must not replace the submitted draft with a preference.
    const selection = this.pending?.selection ?? this.canonical;
    const index = this.choices.findIndex(s => s.provider === selection?.provider && matchesModel(s.model, selection?.model));
    if (index >= 0) this.model.value = String(index);
    this.loadDraft(selection);
  }
  private loadDraft(selection: ModelPreference | undefined) {
    const model = this.choice()?.model;
    this.optionDraft = model?.optionSelections?.find(o => o.model === selection?.model) ?? defaultSelection(model);
    this.renderEfforts(selection?.reasoningEffort); this.sync();
  }
  private renderEfforts(selected?: string) {
    const m = this.choice()?.model, doc = this.effort.ownerDocument;
    this.effort.replaceChildren();
    const defaultName = m?.reasoning?.efforts.find(e => e.id === m.reasoning?.defaultEffort)?.name;
    const option = doc.createElement('option'); option.value = ''; option.textContent = defaultName === undefined ? 'Provider default' : `${defaultName} (default)`; this.effort.append(option);
    for (const e of m?.reasoning?.efforts ?? []) { const option = doc.createElement('option'); option.value = e.id; option.textContent = e.name; this.effort.append(option); }
    this.effort.value = selected ?? '';
  }
  private settle() {
    if (!this.pending?.accepted || this.revision <= this.pending.revision || !equal(this.canonical, this.pending.selection)) return false;
    this.pending = undefined; this.render(); this.picker?.close();
    return true;
  }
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
