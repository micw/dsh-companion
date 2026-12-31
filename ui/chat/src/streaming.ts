/** Browser-only DOM helpers. HTML may only come from the injected safe Markdown renderer. */
export function reconcileTranscriptNodes(parent: Node, incoming: Node): void {
  let current = parent.firstChild;
  for (const next of [...incoming.childNodes]) {
    if (!current) { parent.appendChild(next); continue; }
    const following = current.nextSibling;
    if (current.nodeType !== next.nodeType || current.nodeName !== next.nodeName) parent.replaceChild(next, current);
    else if (current.nodeType === 1) {
      const old = current as Element, fresh = next as Element;
      // KaTeX owns the subtree once rendered. Changed sources get a fresh
      // placeholder so late loads cannot act on a different expression.
      if (old.hasAttribute('data-math-source') || fresh.hasAttribute('data-math-source')) {
        const fallback = old.querySelector('.math-content');
        if (old.getAttribute('data-math-source') !== fresh.getAttribute('data-math-source') || old.className !== fresh.className ||
            (fallback && !fallback.firstElementChild && fallback.textContent !== fresh.querySelector('.math-content')?.textContent))
          parent.replaceChild(next, current);
        current = following;
        continue;
      }
      // The Mermaid controller owns the image and its URL. Keep an unchanged
      // closed fence intact when only the neighbouring Markdown grows.
      if (old.matches('.mermaid-block[data-mermaid-closed="true"]') &&
          fresh.matches('.mermaid-block[data-mermaid-closed="true"]') &&
          old.querySelector('pre code')?.textContent === fresh.querySelector('pre code')?.textContent) {
        current = following;
        continue;
      }
      // Appending prose must not reset consent or load the same remote image again.
      if (old.hasAttribute('data-external-image') || fresh.hasAttribute('data-external-image')) {
        if (old.getAttribute('data-external-image') !== fresh.getAttribute('data-external-image') ||
            old.getAttribute('data-image-alt') !== fresh.getAttribute('data-image-alt')) parent.replaceChild(next, current);
        current = following;
        continue;
      }
      const preserveImage = old.tagName === 'IMG' && old.getAttribute('src')?.startsWith('blob:') && old.parentElement?.matches('.markdown-image[data-image-path]') && old.getAttribute('data-local-image-path') !== null && old.getAttribute('data-local-image-path') === fresh.getAttribute('data-local-image-path');
      for (const name of old.getAttributeNames()) if (!fresh.hasAttribute(name) && !(name === 'src' && preserveImage)) old.removeAttribute(name);
      for (const name of fresh.getAttributeNames()) if (old.getAttribute(name) !== fresh.getAttribute(name)) old.setAttribute(name, fresh.getAttribute(name)!);
      reconcileTranscriptNodes(old, fresh);
    } else if (current.nodeValue !== next.nodeValue) {
      const old = current as CharacterData, value = next.nodeValue ?? '';
      if (value.startsWith(old.data)) old.appendData(value.slice(old.data.length)); else old.data = value;
    }
    current = following;
  }
  while (current) { const next = current.nextSibling; parent.removeChild(current); current = next; }
}
export interface SelectionSnapshot { anchor: number; focus: number; start: number; end: number; selected: string; before: string; after: string }
export function captureSelection(body: Element, selection = body.ownerDocument.getSelection()): SelectionSnapshot | undefined {
  if (!selection || selection.isCollapsed || !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) return;
  const offset = (node: Node, position: number) => { const range = body.ownerDocument.createRange(); range.selectNodeContents(body); range.setEnd(node, position); return range.toString().length; };
  const anchor = offset(selection.anchorNode!, selection.anchorOffset), focus = offset(selection.focusNode!, selection.focusOffset);
  const start = Math.min(anchor, focus), end = Math.max(anchor, focus), text = body.textContent ?? '';
  return { anchor, focus, start, end, selected: text.slice(start, end), before: text.slice(Math.max(0, start - 24), start), after: text.slice(end, end + 24) };
}
export function restoreSelection(body: Element, snapshot: SelectionSnapshot, selection = body.ownerDocument.getSelection()): void {
  if (!selection || !snapshot.selected) return;
  const text = body.textContent ?? '';
  let start = snapshot.start;
  if (text.slice(start, snapshot.end) !== snapshot.selected) {
    const candidates: {start: number; score: number; distance: number}[] = [];
    for (let offset = 0; offset < text.length;) {
      const at = text.indexOf(snapshot.selected, offset); if (at < 0) break;
      const before = text.slice(Math.max(0, at - snapshot.before.length), at), after = text.slice(at + snapshot.selected.length, at + snapshot.selected.length + snapshot.after.length);
      let prefix = 0, suffix = 0;
      while (prefix < Math.min(after.length, snapshot.after.length) && after[prefix] === snapshot.after[prefix]) prefix++;
      while (suffix < Math.min(before.length, snapshot.before.length) && before[before.length - suffix - 1] === snapshot.before[snapshot.before.length - suffix - 1]) suffix++;
      candidates.push({start: at, score: prefix + suffix, distance: Math.abs(at - snapshot.start)}); offset = at + snapshot.selected.length;
    }
    candidates.sort((a,b) => b.score - a.score || a.distance - b.distance);
    if (!candidates.length || (candidates[1] && candidates[0].score === candidates[1].score && candidates[0].distance === candidates[1].distance)) return;
    start = candidates[0].start;
  }
  const point = (offset: number): [Node, number] | undefined => {
    const walker = body.ownerDocument.createTreeWalker(body, 4); let last: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) { last = node; const length = node.nodeValue?.length ?? 0; if (offset <= length) return [node, offset]; offset -= length; }
    return last ? [last, last.nodeValue?.length ?? 0] : undefined;
  };
  const backwards = snapshot.anchor > snapshot.focus;
  const anchor = point(backwards ? start + snapshot.selected.length : start), focus = point(backwards ? start : start + snapshot.selected.length);
  if (anchor && focus) selection.setBaseAndExtent(...anchor, ...focus);
}
export interface StreamingRendererOptions { render: (source: string) => string; onLayoutChanged?: (body: HTMLElement) => void; document?: Document; isInteracting?: () => boolean }
export class StreamingRenderer {
  private pending = new Map<HTMLElement,string>();
  private cancelFrame?: () => void;
  private pointer = false;
  get interacting(): boolean { return this.pointer || !!this.options.isInteracting?.(); }
  private disposed = false;
  private doc: Document;
  private down = () => { this.pointer = true; };
  private up = () => { this.pointer = false; this.schedule(); };
  private selectionChanged = () => { this.schedule(); };
  constructor(private options: StreamingRendererOptions) {
    this.doc = options.document ?? document;
    this.doc.addEventListener('pointerdown', this.down); this.doc.addEventListener('pointerup', this.up); this.doc.addEventListener('pointercancel', this.up); this.doc.addEventListener('selectionchange', this.selectionChanged);
  }
  update(body: HTMLElement, rawMarkdown: string): void { if (this.disposed) return; this.pending.set(body, rawMarkdown); this.schedule(); }
  private schedule(): void {
    if (this.disposed || this.interacting || !this.pending.size || this.cancelFrame) return;
    const view = this.doc.defaultView;
    const run = () => { this.cancelFrame = undefined; this.flush(); };
    if (view?.requestAnimationFrame) {
      const frame = view.requestAnimationFrame(run);
      this.cancelFrame = () => view.cancelAnimationFrame?.(frame);
    } else {
      const timer = setTimeout(run, 16);
      this.cancelFrame = () => clearTimeout(timer);
    }
  }
  flush(body?: HTMLElement): void {
    if (this.disposed || this.interacting) return;
    this.cancelFrame?.(); this.cancelFrame = undefined;
    for (const [target, source] of [...this.pending]) {
      if (body && target !== body) continue;
      const selection = this.doc.getSelection(), saved = captureSelection(target, selection);
      if (!saved && selection && !selection.isCollapsed && (target.contains(selection.anchorNode) || target.contains(selection.focusNode))) continue;
      const template = this.doc.createElement('template'); template.innerHTML = this.options.render(source);
      reconcileTranscriptNodes(target, template.content); if (saved) restoreSelection(target, saved, selection);
      this.pending.delete(target); this.options.onLayoutChanged?.(target);
    }
  }
  reset(): void { this.flush(); this.pending.clear(); this.cancelFrame?.(); this.cancelFrame = undefined; }
  dispose(): void { this.reset(); this.disposed = true; this.doc.removeEventListener('pointerdown', this.down); this.doc.removeEventListener('pointerup', this.up); this.doc.removeEventListener('pointercancel', this.up); this.doc.removeEventListener('selectionchange', this.selectionChanged); }
}
/** Scroll events alone never change follow intent: layout and history mutations are not gestures. */
export class ScrollController {
  mode: 'follow' | 'sticky' = 'follow';
  private anchor?: {node: Element; top: number; height: number; scroll: number};
  private touching?: number;
  private disposed = false;
  private wheel = (event: WheelEvent) => { if (event.deltaY < 0) this.mode = 'sticky'; else if (event.deltaY > 0 && this.atBottom()) this.mode = 'follow'; };
  private key = (event: KeyboardEvent) => { if ((event.target as Element)?.closest('input,textarea,[contenteditable="true"]')) return; if (['ArrowUp','PageUp','Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) this.mode = 'sticky'; else if (event.key === 'End' || (['ArrowDown','PageDown',' '].includes(event.key) && this.atBottom())) this.mode = 'follow'; };
  private touchStart = (event: TouchEvent) => { this.touching = event.touches[0]?.clientY; };
  private touchMove = (event: TouchEvent) => { const y = event.touches[0]?.clientY; if (y !== undefined && this.touching !== undefined) { if (y > this.touching) this.mode = 'sticky'; else if (y < this.touching && this.atBottom()) this.mode = 'follow'; } this.touching = y; };
  constructor(private root: HTMLElement) { root.addEventListener('wheel', this.wheel, {passive:true}); root.addEventListener('keydown', this.key); root.addEventListener('touchstart', this.touchStart, {passive:true}); root.addEventListener('touchmove', this.touchMove, {passive:true}); }
  private atBottom(): boolean { return this.root.scrollHeight - this.root.clientHeight - this.root.scrollTop <= 24; }
  onLayoutChanged(): void { if (!this.disposed && this.mode === 'follow' && !this.anchor) this.root.scrollTop = Math.max(0, this.root.scrollHeight - this.root.clientHeight); }
  beginPrepend(): void { const top = this.root.getBoundingClientRect().top; const node = [...this.root.children].find(child => child.getBoundingClientRect().bottom > top); if (node) this.anchor = {node, top: node.getBoundingClientRect().top, height:this.root.scrollHeight, scroll:this.root.scrollTop}; }
  endPrepend(): void { const anchor = this.anchor; if (!anchor) return; this.root.scrollTop = anchor.scroll + (anchor.node.isConnected ? anchor.node.getBoundingClientRect().top - anchor.top : this.root.scrollHeight - anchor.height); this.anchor = undefined; }
  reset(): void { this.mode = 'follow'; this.anchor = undefined; this.touching = undefined; }
  dispose(): void { this.disposed = true; this.reset(); this.root.removeEventListener('wheel',this.wheel); this.root.removeEventListener('keydown',this.key); this.root.removeEventListener('touchstart',this.touchStart); this.root.removeEventListener('touchmove',this.touchMove); }
}
