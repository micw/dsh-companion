/** One compact composer disclosure. Never performs a session mutation. */
export function setupPopover(trigger: HTMLButtonElement, panel: HTMLElement): () => void {
  const document = trigger.ownerDocument;
  const close = () => { panel.hidden = true; trigger.setAttribute('aria-expanded', 'false'); };
  const click = () => {
    const opening = panel.hidden;
    for (const other of document.querySelectorAll<HTMLElement>('.composer-popover')) if (other !== panel) other.hidden = true;
    for (const other of document.querySelectorAll('[aria-controls][aria-expanded]')) if (other !== trigger && other.getAttribute('aria-controls') !== 'sidebar') other.setAttribute('aria-expanded', 'false');
    panel.hidden = !opening; trigger.setAttribute('aria-expanded', String(opening));
  };
  const outside = (event: Event) => { const target = event.target as Node; if (!panel.contains(target) && !trigger.contains(target)) close(); };
  const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !panel.hidden) { event.preventDefault(); close(); trigger.focus(); } };
  trigger.addEventListener('click', click); document.addEventListener('click', outside); document.addEventListener('keydown', key);
  return close;
}
