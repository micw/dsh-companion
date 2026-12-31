import { searchResults, type SearchHit } from './protocol';

// Navigation mirrors the authoritative selectors; filtering never changes selection.
export function setupSidebar(onOpen?: () => void) {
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
      onOpen?.();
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
  type Search = (query: string) => Promise<unknown>;
  let search: Search | undefined;
  let revision = 0, note = '', loading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hits = new Map<string, SearchHit>();
  const fold = (text: string) => text.normalize('NFC').toLowerCase();
  function updateSearch() {
    const owner = ++revision, query = filter.value.trim(), request = search;
    clearTimeout(timer);
    hits.clear();
    note = '';
    if (query && request && query.length <= 500) {
      note = 'Searching messages and titles…';
      timer = setTimeout(async () => {
        try {
          const result = searchResults(await request(query));
          if (owner !== revision) return;
          hits = result.hits;
          note = [result.indexing ? 'Index updating; results may be incomplete.' : '',
            result.hasMore ? 'More matches available. Refine your search.' : ''].filter(Boolean).join(' ');
        } catch {
          if (owner !== revision) return;
          note = 'History search unavailable. Showing titles and paths only.';
        }
        sync();
      }, 250);
    } else if (query && !loading && session.options.length) note = 'Searching titles and paths only.';
    sync();
  }
  function setSearch(request?: Search, refreshing = false) {
    search = request;
    loading = refreshing;
    updateSearch();
  }
  function list(select: HTMLSelectElement, target: HTMLElement, kind: 'runtime' | 'session', query = '') {
    target.replaceChildren();
    const options = [...select.options].filter(option => option.value && (fold(option.text).includes(query)
      || (kind === 'session' && hits.has(option.value))));
    for (const option of options) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = option.text;
      const hit = kind === 'session' && hits.get(option.value);
      if (hit && hit.snippet && !fold(option.text).includes(query)) {
        const snippet = document.createElement('small');
        snippet.textContent = `${hit.titleMatch ? 'Title' : 'Message'}: ${hit.snippet}`;
        button.append(snippet);
      }
      button.dataset[kind + 'Id'] = option.value;
      button.setAttribute('aria-pressed', String(option.value === select.value));
      button.disabled = select.disabled;
      button.onclick = () => {
        if (select.value !== option.value) { select.value = option.value; select.dispatchEvent(new Event('change')); }
        if (kind === 'session') setOpen(false);
      };
      target.append(button);
    }
    const hint = kind === 'session' ? (loading ? 'Refreshing sessions…' : note) : '';
    if (!options.length && (!hint || (!loading && !search))) {
      const empty = document.createElement('p'); empty.className = 'empty-list';
      empty.textContent = kind === 'runtime' ? 'No runtimes available.' : query ? 'No matching sessions.' : 'Select a runtime to see its sessions.';
      target.append(empty);
    }
    if (kind === 'session') get('session-count').textContent = `${options.length} session${options.length === 1 ? '' : 's'}${hint ? ` · ${hint}` : ''}`;
  }
  function sync() {
    const active = document.activeElement as HTMLElement | null;
    const runtimeId = active?.dataset.runtimeId, sessionId = active?.dataset.sessionId;
    list(runtime, get('runtime-list'), 'runtime');
    list(session, get('session-list'), 'session', fold(filter.value.trim()));
    get('selection-title').textContent = session.selectedOptions[0]?.value ? session.selectedOptions[0].text : 'Choose a session';
    if (runtimeId || sessionId) {
      const replacement = [...sidebar.querySelectorAll<HTMLButtonElement>('button')].find(button => runtimeId ? button.dataset.runtimeId === runtimeId : button.dataset.sessionId === sessionId);
      if (replacement && !replacement.disabled) replacement.focus();
    }
  }
  filter.addEventListener('input', updateSearch);
  setOpen(false); sync();
  return Object.assign(sync, { setSearch });
}
