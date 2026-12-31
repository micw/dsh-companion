export interface MathApi {
    render(source: string, element: HTMLElement, options: {
        displayMode: boolean;
        trust: false;
        strict: 'error';
        throwOnError: true;
        globalGroup: false;
        macros: Record<string, string>;
        maxSize: number;
        maxExpand: number;
    }): void;
}

// KaTeX can paint untrusted commands as error text instead of throwing. Keep
// those formulas as source. The security boundary is trust:false, not this list.
const unsupported = /\\(?:href|url|includegraphics|htmlClass|htmlId|htmlStyle|htmlData|html@mathml|gdef|xdef|global|def|edef|let|futurelet|newcommand|renewcommand|providecommand)(?![a-zA-Z@])/;

export class MathController {
    private pending = new Set<HTMLElement>();
    private seen = new WeakSet<HTMLElement>();
    private loading?: Promise<MathApi>;
    private scheduled = false;
    private resume?: ReturnType<typeof setTimeout>;

    constructor(private root: HTMLElement, private load: () => Promise<MathApi>,
        private interacting: () => boolean, private changed: () => void) {
        for (const event of ['pointerup', 'pointercancel', 'selectionchange'])
            root.ownerDocument.addEventListener(event, this.schedule);
    }

    scan(body: HTMLElement) {
        for (const node of body.querySelectorAll<HTMLElement>('[data-math-source]')) {
            if (this.seen.has(node)) continue;
            const source = node.dataset.mathSource!;
            if (!source || source.length > (node.classList.contains('math-block') ? 16384 : 4096) || unsupported.test(source)) continue;
            this.pending.add(node);
        }
        this.schedule();
    }

    private schedule = () => {
        if (this.scheduled || this.resume !== undefined || !this.pending.size) return;
        this.scheduled = true;
        // History rows are scanned just before insertion. Coalesce them and
        // check ownership after loading, including resets and abandoned turns.
        this.loading ??= Promise.resolve().then(() => this.load());
        void this.loading.then(api => {
            this.scheduled = false;
            if (this.interacting()) return;
            const selection = this.root.ownerDocument.getSelection();
            let changed = false;
            // Yield between batches when restoring a long math-heavy session.
            let count = 0, units = 0;
            for (const node of this.pending) {
                if (count >= 16 || units >= 16384) {
                    this.resume = setTimeout(() => { this.resume = undefined; this.schedule(); }, 0);
                    break;
                }
                if (!this.root.contains(node)) { this.pending.delete(node); continue; }
                if (selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(node)) continue;
                this.pending.delete(node);
                this.seen.add(node);
                const content = node.querySelector<HTMLElement>('.math-content');
                if (!content) continue;
                const source = node.dataset.mathSource!;
                count++;
                units += source.length;
                const result = content.cloneNode(false) as HTMLElement;
                try {
                    api.render(source, result, {
                        displayMode: node.classList.contains('math-block'), trust: false,
                        strict: 'error', throwOnError: true, globalGroup: false, macros: {},
                        maxSize: 20, maxExpand: 500,
                    });
                } catch { continue; } // Never insert parser errors or partially rendered output.
                content.replaceWith(result);
                changed = true;
            }
            if (changed) this.changed();
        }, () => {
            this.scheduled = false;
            this.pending.clear();
        });
    };

    reset() {
        this.pending.clear();
        clearTimeout(this.resume);
        this.resume = undefined;
    }
    dispose() {
        this.reset();
        for (const event of ['pointerup', 'pointercancel', 'selectionchange'])
            this.root.ownerDocument.removeEventListener(event, this.schedule);
    }
}
