import type { MarkdownImage } from './host';

/** View-scoped, bounded local image hydration. No host capability means no requests. */
export class MarkdownImagesController {
  private cache = new Map<string, Promise<string | undefined>>();
  private urls = new Map<string, number>();
  private retainedBytes = 0;
  private nodes = new Map<HTMLElement, { path: string; url?: string }>();
  private queue: Array<() => void> = [];
  private active = 0;
  private epoch = 0;
  private disposed = false;
  private observer?: MutationObserver;
  constructor(private root: HTMLElement, private load: (path: string) => Promise<MarkdownImage>, private layout: () => void = () => {}) {
    const Observer = root.ownerDocument.defaultView?.MutationObserver;
    if (Observer) { this.observer = new Observer(() => this.scan()); this.observer.observe(root, { childList: true, subtree: true }); }
  }
  scan(): void {
    if (this.disposed) return;
    for (const [node] of this.nodes) if (!this.root.contains(node)) this.nodes.delete(node);
    for (const url of this.urls.keys()) if (![...this.nodes.values()].some(state => state.url === url)) {
      // Keep a cached result while hydration callbacks are still attaching it.
      if (![...this.root.querySelectorAll<HTMLElement>('.markdown-image[data-image-path]')].some(node => !this.nodes.has(node))) {
        URL.revokeObjectURL(url); this.retainedBytes -= this.urls.get(url) ?? 0; this.urls.delete(url);
        for (const [path, result] of this.cache) void result.then(value => { if (value === url && this.cache.get(path) === result) this.cache.set(path, Promise.resolve(undefined)); });
      }
    }
    for (const node of this.root.querySelectorAll<HTMLElement>('.markdown-image[data-image-path]')) {
      const path = node.dataset.imagePath!;
      const old = this.nodes.get(node);
      if (old?.path === path) { if (old.url) this.attach(node, old.url); continue; }
      const state: { path: string; url?: string } = { path }; this.nodes.set(node, state);
      let pending = this.cache.get(path);
      if (!pending && this.cache.size < 32) {
        const epoch = this.epoch;
        pending = new Promise<string | undefined>(resolve => {
          this.queue.push(() => {
            this.active++;
            void Promise.resolve().then(() => this.load(path)).then(image => {
              if (epoch !== this.epoch || this.disposed) return undefined;
              if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mediaType) || image.data.length > 27962028 || (image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(image.data))) return undefined;
              const decodedLength = image.data.length / 4 * 3 - (image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0);
              if (decodedLength > 20 * 1024 * 1024 || this.retainedBytes + decodedLength > 64 * 1024 * 1024) return undefined;
              const raw = atob(image.data); if (!raw.length || raw.length > 20 * 1024 * 1024) return undefined;
              const signature = image.mediaType === 'image/png' ? raw.startsWith('\x89PNG\r\n\x1a\n')
                : image.mediaType === 'image/jpeg' ? raw.startsWith('\xff\xd8\xff')
                : image.mediaType === 'image/gif' ? /^(?:GIF87a|GIF89a)/u.test(raw)
                : raw.startsWith('RIFF') && raw.slice(8, 12) === 'WEBP';
              if (!signature) return undefined;
              const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
              const url = URL.createObjectURL(new Blob([bytes], { type: image.mediaType })); this.urls.set(url, raw.length); this.retainedBytes += raw.length; return url;
            }).catch(() => undefined).then(resolve).finally(() => { this.active--; this.pump(); });
          });
        });
        this.cache.set(path, pending); this.pump();
      }
      const epoch = this.epoch;
      void pending?.then(url => {
        if (!url || epoch !== this.epoch || this.disposed || !this.root.contains(node) || this.nodes.get(node) !== state || node.dataset.imagePath !== path) return;
        state.url = url; this.attach(node, url); this.layout();
      });
    }
  }
  private attach(node: HTMLElement, url: string) { const img = node.querySelector('img'); if (img && img.getAttribute('src') !== url) img.setAttribute('src', url); }
  private pump() { while (this.active < 4 && this.queue.length) this.queue.shift()!(); }
  reset() { this.epoch++; this.queue = []; this.cache.clear(); this.nodes.clear(); for (const url of this.urls.keys()) URL.revokeObjectURL(url); this.urls.clear(); this.retainedBytes = 0; }
  dispose() { this.disposed = true; this.observer?.disconnect(); this.reset(); }
}
