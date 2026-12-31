interface PickerOptionGroup {
  id: string;
  name: string;
  values: { id: string; name: string; selected: boolean; disabled: boolean; choose: () => void }[];
}

export interface ModelPickerHost {
  trigger: HTMLButtonElement;
  panel: HTMLElement;
  choices: HTMLElement;
  efforts: HTMLElement;
  search: HTMLInputElement;
}

/** Projects the native controls and option actions without owning a selection. */
export class ModelPicker {
  private reset: HTMLButtonElement;
  private notice: HTMLElement;
  private modelOptions: HTMLElement;
  private groups: PickerOptionGroup[] = [];
  constructor(private host: ModelPickerHost, private model: HTMLSelectElement, private effort: HTMLSelectElement, resetDraft: () => void) {
    const { trigger, panel, choices, efforts, search } = host;
    this.modelOptions = panel.ownerDocument.createElement('div');
    this.reset = panel.ownerDocument.createElement('button');
    this.reset.type = 'button'; this.reset.className = 'effort-option'; this.reset.textContent = 'Reset to defaults';
    this.reset.onclick = resetDraft;
    efforts.after(this.modelOptions, this.reset);
    this.notice = panel.ownerDocument.createElement('p');
    this.notice.className = 'model-draft-notice';
    this.notice.setAttribute('role', 'status');
    panel.append(this.notice);
    panel.hidden = true;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.onclick = () => { if (panel.hidden) { panel.hidden = false; trigger.setAttribute('aria-expanded', 'true'); search.focus(); } else this.close(); };
    search.addEventListener('input', () => this.renderOptions());
    panel.ownerDocument.addEventListener('click', event => {
      const target = event.target as Node | null;
      if (!panel.hidden && target && !event.composedPath().includes(panel) && !event.composedPath().includes(trigger) && !panel.contains(target) && !trigger.contains(target)) this.close();
    });
    panel.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); this.close(); } });
    for (const container of [choices, efforts]) this.bindKeyboard(container);
  }
  private bindKeyboard(container: HTMLElement) {
    container.addEventListener('keydown', event => {
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    });
  }
  close() {
    if (this.host.panel.hidden) return;
    this.host.panel.hidden = true;
    this.host.trigger.setAttribute('aria-expanded', 'false');
    this.host.trigger.focus();
  }
  sync(current: string, status: string, dirty: boolean, canReset: boolean, groups: PickerOptionGroup[]) {
    this.groups = groups;
    this.reset.disabled = this.model.disabled || !canReset;
    this.host.trigger.textContent = current;
    this.host.trigger.title = `${current}\n${status}`;
    this.host.trigger.disabled = this.model.disabled;
    this.notice.textContent = dirty ? 'Draft selection — press Apply to use this selection.' : '';
    this.notice.hidden = !dirty;
    this.renderOptions();
  }
  private renderOptions() {
    const { choices, efforts, search } = this.host, doc = choices.ownerDocument;
    const active = doc.activeElement as HTMLElement | null;
    const focusKey = active?.dataset.modelPickerKey;
    const filter = search.value.trim().toLocaleLowerCase();
    choices.replaceChildren(); efforts.replaceChildren();
    for (const group of Array.from(this.model.children)) {
      if (group.tagName !== 'OPTGROUP') continue;
      const nativeGroup = group as HTMLOptGroupElement;
      const matches = Array.from(nativeGroup.children).filter((option): option is HTMLOptionElement => option.tagName === 'OPTION' && `${nativeGroup.label} ${option.textContent}`.toLocaleLowerCase().includes(filter));
      if (!matches.length) continue;
      const heading = doc.createElement('h3'); heading.className = 'model-provider'; heading.textContent = nativeGroup.label; choices.append(heading);
      for (const option of matches) {
        const button = this.button(option, this.model, 'model-option', `model-${option.value}`);
        button.disabled ||= nativeGroup.disabled;
        choices.append(button);
      }
    }
    if (!choices.childElementCount) { const empty = doc.createElement('p'); empty.textContent = 'No matching models'; choices.append(empty); }
    for (const option of Array.from(this.effort.options)) efforts.append(this.button(option, this.effort, 'effort-option', `effort-${option.value}`));
    this.modelOptions.replaceChildren();
    for (const option of this.groups) {
      const group = doc.createElement('div'); group.className = 'model-setting';
      group.setAttribute('role', 'group'); group.setAttribute('aria-label', option.name);
      const title = doc.createElement('h3'); title.className = 'model-provider'; title.textContent = option.name;
      group.append(title);
      for (const value of option.values) {
        const button = doc.createElement('button'); button.type = 'button'; button.className = 'effort-option';
        button.textContent = value.name; button.disabled = value.disabled;
        button.dataset.modelPickerKey = JSON.stringify([option.id, value.id]);
        button.setAttribute('aria-pressed', String(value.selected));
        button.onclick = value.choose;
        group.append(button);
      }
      this.bindKeyboard(group);
      this.modelOptions.append(group);
    }
    if (focusKey) for (const button of Array.from(this.host.panel.querySelectorAll<HTMLButtonElement>('button[data-model-picker-key]'))) if (button.dataset.modelPickerKey === focusKey && !button.disabled) button.focus();
  }
  private button(option: HTMLOptionElement, select: HTMLSelectElement, className: string, key: string) {
    const button = select.ownerDocument.createElement('button');
    button.type = 'button'; button.className = className; button.textContent = option.textContent;
    button.dataset.modelPickerKey = key;
    button.setAttribute('aria-pressed', String(option.selected));
    button.disabled = select.disabled || option.disabled;
    button.onclick = () => {
      if (button.disabled || select.disabled || option.disabled) return;
      select.value = option.value;
      select.dispatchEvent(new select.ownerDocument.defaultView!.Event('change', { bubbles: true }));
    };
    return button;
  }
}
