export interface Selection { version: 1; runtime: string; session: string }
export interface SelectionBrowser {
  document: { baseURI: string; URL: string };
  readonly sessionStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  readonly localStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  history: Pick<History, 'replaceState' | 'state'>;
}
const validId = (value: unknown, max: number, empty = false): value is string => typeof value === 'string' && (empty || value.length > 0) && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
export function selectionKey(baseURI: string): string {
  const base = new URL('./', baseURI);
  return `dshCompanion:selected:${base.origin}${base.pathname}`;
}
function validSelection(value: unknown): value is Selection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3 && v.version === 1 && validId(v.runtime, 128) && validId(v.session, 256, true);
}
/** Explicit URL keys (even empty or unknown IDs) suppress saved selection entirely. */
export function readSelection(browser: SelectionBrowser): Selection {
  const params = new URL(browser.document.URL).searchParams;
  if (params.has('runtime') || params.has('session')) {
    const runtime = params.get('runtime') ?? '', session = params.get('session') ?? '';
    return { version: 1, runtime: validId(runtime, 128) ? runtime : '', session: validId(session, 256, true) ? session : '' };
  }
  // The current tab wins; a fresh installed-app launch falls back to the last device selection.
  for (const storage of ['sessionStorage', 'localStorage'] as const) {
    try {
      const value: unknown = JSON.parse(browser[storage]?.getItem(selectionKey(browser.document.baseURI)) ?? 'null');
      if (validSelection(value)) return value;
    } catch { /* Each storage is optional, including when its getter is denied. */ }
  }
  return { version: 1, runtime: '', session: '' };
}
/** Persist IDs only; failures must never interrupt selection or attachment. */
export function persistSelection(browser: SelectionBrowser, runtime: string, session: string): void {
  if (!validId(runtime, 128, true) || !validId(session, 256, true) || (!runtime && session)) return;
  for (const storage of ['sessionStorage', 'localStorage'] as const) {
    try {
      const key = selectionKey(browser.document.baseURI);
      if (runtime) browser[storage]?.setItem(key, JSON.stringify({ version: 1, runtime, session }));
      else browser[storage]?.removeItem(key);
    } catch { /* One denied store must not prevent the other store or URL persistence. */ }
  }
  try {
    const url = new URL(browser.document.URL);
    if (runtime) url.searchParams.set('runtime', runtime); else url.searchParams.delete('runtime');
    if (session) url.searchParams.set('session', session); else url.searchParams.delete('session');
    browser.history.replaceState(browser.history.state, '', url.href);
  } catch { /* Sandboxed history must not break the UI. */ }
}
