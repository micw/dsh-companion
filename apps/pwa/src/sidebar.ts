// Navigation mirrors the authoritative selectors; filtering never changes selection.
export function setupSidebar() {
  const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const sidebar = get('sidebar'), toggle = get<HTMLButtonElement>('menu-toggle');
  const backdrop = get<HTMLButtonElement>('sidebar-backdrop'), close = get<HTMLButtonElement>('sidebar-close');
  const filter = get<HTMLInputElement>('session-filter');
  const runtime = get<HTMLSelectElement>('runtime'), session = get<HTMLSelectElement>('session');
  const mobile = () => window.matchMedia ? window.matchMedia('(max-width: 760px)').matches : window.innerWidth <= 760;
  let open = false;
  let returnFocus: HTMLElement | null = null;
  const content = get('workspace');
  function setOpen(value: boolean) {
    open = value && mobile();
    sidebar.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    backdrop.hidden = !open;
    sidebar.inert = mobile() && !open;
    content.inert = open;
    get('app-header').inert = open;
    if (open) {
      returnFocus = document.activeElement as HTMLElement;
      sidebar.setAttribute('role', 'dialog');
      sidebar.setAttribute('aria-modal', 'true');
      close.focus();
    } else {
      sidebar.removeAttribute('role');
      sidebar.removeAttribute('aria-modal');
      if (returnFocus) { returnFocus.focus(); returnFocus = null; }
    }
  }
  toggle.onclick = () => setOpen(!open);
  close.onclick = backdrop.onclick = () => setOpen(false);
  window.addEventListener('resize', () => { if (!mobile()) setOpen(false); else sidebar.inert = !open; });
  document.addEventListener('keydown', event => {
    if (!open) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
    if (event.key === 'Tab') {
      const items = [...sidebar.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')].filter(el => !el.hidden);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && (document.activeElement === first || !sidebar.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !sidebar.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
    }
  });
  function list(select: HTMLSelectElement, target: HTMLElement, kind: 'runtime' | 'session', query = '') {
    target.replaceChildren();
    const options = [...select.options].filter(option => option.value && option.text.toLocaleLowerCase().includes(query));
    for (const option of options) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = option.text;
      button.dataset[kind + 'Id'] = option.value;
      button.setAttribute('aria-pressed', String(option.value === select.value));
      button.disabled = select.disabled;
      button.onclick = () => {
        if (select.value !== option.value) { select.value = option.value; select.dispatchEvent(new Event('change')); }
        if (kind === 'session') setOpen(false);
      };
      target.append(button);
    }
    if (!options.length) {
      const empty = document.createElement('p'); empty.className = 'empty-list';
      empty.textContent = kind === 'runtime' ? 'No runtimes available.' : query ? 'No matching sessions.' : 'Select a runtime to see its sessions.';
      target.append(empty);
    }
    if (kind === 'session') get('session-count').textContent = `${options.length} session${options.length === 1 ? '' : 's'}`;
  }
  function sync() {
    const active = document.activeElement as HTMLElement | null;
    const runtimeId = active?.dataset.runtimeId, sessionId = active?.dataset.sessionId;
    list(runtime, get('runtime-list'), 'runtime');
    list(session, get('session-list'), 'session', filter.value.trim().toLocaleLowerCase());
    get('selection-title').textContent = session.selectedOptions[0]?.value ? session.selectedOptions[0].text : 'Choose a session';
    if (runtimeId || sessionId) {
      const replacement = [...sidebar.querySelectorAll<HTMLButtonElement>('button')].find(button => runtimeId ? button.dataset.runtimeId === runtimeId : button.dataset.sessionId === sessionId);
      if (replacement && !replacement.disabled) replacement.focus();
    }
  }
  filter.addEventListener('input', sync);
  setOpen(false); sync();
  return sync;
}
