export interface MermaidApi {
  initialize(options: {startOnLoad: false; securityLevel: 'strict'; suppressErrorRendering: true; theme: 'dark' | 'default'; htmlLabels: false}): void;
  render(id: string, source: string): Promise<{svg: string}>;
}
export interface MermaidControllerOptions { load: () => Promise<MermaidApi>; theme: () => 'dark' | 'default'; onLayoutChanged?: () => void }
interface ImageEntry {key: string; url: string; image: HTMLImageElement}
let sequence = 0;
// Mermaid configuration is module-wide, even when multiple transcript views share its loader.
let renderQueue: Promise<void> = Promise.resolve();
/** Optional Mermaid is adapter-injected; model output is never inserted as SVG DOM. */
export class MermaidController {
  private generation = 0;
  private disposed = false;
  private loader?: Promise<MermaidApi>;
  private cache = new Map<string,string>();
  private images = new Map<Element,ImageEntry>();
  private attempts = new WeakMap<Element,string>();
  constructor(private options: MermaidControllerOptions) {}
  private source(block: Element): string | undefined { if (block.getAttribute('data-mermaid-closed') !== 'true') return; const source = block.querySelector('pre code')?.textContent; return source && source.trim() && source.length <= 20_000 ? source : undefined; }
  private remove(block: Element): void { const entry = this.images.get(block); if (entry) { URL.revokeObjectURL(entry.url); entry.image.remove(); this.images.delete(block); } block.classList.remove('mermaid-rendered'); }
  scan(root: ParentNode): Promise<void> {
    if (this.disposed) return Promise.resolve();
    for (const [block, entry] of this.images) {
      if (!block.isConnected || this.source(block) === undefined || entry.key !== `${this.options.theme()}\0${this.source(block)}`) {
        this.remove(block);
      } else if (entry.image.parentNode !== block || !entry.image.isConnected) {
        // Markdown reconciliation legitimately removes generated children. Recreate from
        // the SVG cache, but never reuse a revoked URL or retry a failed render key.
        this.remove(block);
        this.attempts.delete(block);
      } else if (entry.image.complete && entry.image.naturalWidth > 0) {
        block.classList.add('mermaid-rendered');
      }
    }
    const jobs: Promise<void>[] = [];
    const blocks = [...root.querySelectorAll('.mermaid-block')];
    if ((root as Node).nodeType === 1 && (root as Element).matches('.mermaid-block')) blocks.unshift(root as Element);
    for (const block of blocks) {
      const source = this.source(block); if (!source || !block.isConnected) continue;
      const theme = this.options.theme(), key = `${theme}\0${source}`;
      if (this.images.has(block) || this.attempts.get(block) === key) continue;
      this.attempts.set(block,key);
      const generation = this.generation;
      // Serialize initialization/render because Mermaid maintains module-wide configuration.
      const job = renderQueue.then(async () => {
        const valid = () => !this.disposed && generation === this.generation && block.isConnected && this.source(block) === source && this.options.theme() === theme;
        if (!valid()) return;
        try {
          this.loader ??= this.options.load();
          const api = await this.loader; if (!valid()) return;
          let svg = this.cache.get(key);
          if (svg === undefined) {
            // Native SVG labels do not depend on HTML layout inside an SVG image.
            api.initialize({startOnLoad:false,securityLevel:'strict',suppressErrorRendering:true,htmlLabels:false,theme});
            svg = (await api.render(`dsh-mermaid-${++sequence}`,source)).svg;
            if (!valid()) return;
            this.cache.set(key,svg); if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
          } else { this.cache.delete(key); this.cache.set(key,svg); }
          if (!valid()) return;
          // Mermaid's responsive width="100%" has no useful intrinsic size as an external image.
          // Preserve its viewBox dimensions without inserting SVG into the application DOM.
          const viewBox = /\bviewBox="\s*([\d.e+-]+)[ ,]+([\d.e+-]+)[ ,]+([\d.e+-]+)[ ,]+([\d.e+-]+)\s*"/i.exec(svg);
          let imageSvg = svg;
          if (viewBox) {
            const width = Number(viewBox[3]), height = Number(viewBox[4]);
            if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= 20_000 && height <= 20_000) {
              imageSvg = svg.replace(/<svg\b([^>]*)>/i, (_tag, attributes: string) => `<svg${attributes.replace(/\s(?:width|height)="[^"]*"/gi, '')} width="${width}" height="${height}">`);
            }
          }
          const url = URL.createObjectURL(new Blob([imageSvg],{type:'image/svg+xml'}));
          const image = block.ownerDocument.createElement('img'); image.className = 'mermaid-diagram'; image.alt = 'Mermaid diagram'; image.src = url;
          this.remove(block); this.images.set(block,{key,url,image});
          image.addEventListener('load',() => { if (valid() && this.images.get(block)?.image === image) { block.classList.add('mermaid-rendered'); this.options.onLayoutChanged?.(); } });
          image.addEventListener('error',() => { if (this.images.get(block)?.image === image) { this.remove(block); this.options.onLayoutChanged?.(); } });
          block.append(image);
        } catch { /* Keep the escaped code fallback. Failed keys are not retried on every scan. */ }
      });
      renderQueue = job.catch(() => {}); jobs.push(job);
    }
    return Promise.all(jobs).then(() => undefined);
  }
  reset(): void { this.generation++; for (const block of this.images.keys()) this.remove(block); this.cache.clear(); this.attempts = new WeakMap(); }
  dispose(): void { this.reset(); this.disposed = true; }
}
