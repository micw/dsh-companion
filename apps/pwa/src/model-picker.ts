export interface ModelPickerHost {
  trigger: HTMLButtonElement;
  panel: HTMLElement;
  choices: HTMLElement;
  efforts: HTMLElement;
  search: HTMLInputElement;
}

/** A projection of native controls; never stores canonical or draft selections. */
export class ModelPicker {
  private notice: HTMLElement;
  constructor(private host: ModelPickerHost, private model: HTMLSelectElement, private effort: HTMLSelectElement) {
    const { trigger, panel, choices, efforts, search } = host;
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
    for (const container of [choices, efforts]) container.addEventListener('keydown', event => {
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
  sync(current: string, status: string, dirty: boolean) {
    this.host.trigger.textContent = current;
    this.host.trigger.title = `${current}\n${status}`;
    this.host.trigger.disabled = this.model.disabled;
    this.notice.textContent = dirty ? 'Draft selection — press Apply to use this model and effort.' : '';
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
