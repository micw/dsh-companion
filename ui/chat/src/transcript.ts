import { decodeTranscriptEvent, type ProcessOperation, type Role } from './contracts';
import { approvalOperation, type TranscriptHost } from './host';
import { StreamingRenderer, ScrollController } from './streaming';
import { MermaidController, type MermaidApi } from './mermaid';
import { MarkdownImagesController } from './markdownImages';
import { MathController, type MathApi } from './math';
import { renderTurnSummary, updateTurnSummary } from './summary';
export interface TranscriptOptions {
    markdown: {
        render(source: string): string;
        portable?(source: string): string;
    };
    host?: TranscriptHost;
    onRunning?(running: boolean): void;
    onStatus?(text: string): void;
    onHistoryState?(hasMore: boolean): void;
    onViewState?(state: Record<string, boolean>): void;
    optionalTheme?: () => 'dark' | 'default';
    loadMermaid?: () => Promise<MermaidApi>;
    loadMath?: () => Promise<MathApi>;
    onFork?(turn: number, step: number): void;
    renderToolResult?(toolName: string, detail: string): HTMLElement | undefined;
    onMutation?(): void;
    isInteracting?(): boolean;
    manageScroll?: boolean;
}
interface Row {
    root: HTMLDetailsElement | HTMLDivElement;
    header: HTMLElement;
    title: HTMLElement;
    summary: HTMLElement;
    body: HTMLElement;
    detail?: string;
    badge?: HTMLElement;
    panel?: HTMLElement;
    tokens?: number;
    tokenTurn?: number;
    tokenStep?: number;
    tokenBasis?: string;
    tokenTotal?: boolean;
    retry?: number;
    maxRetries?: number;
    failure?: string;
}
interface Turn {
    root: HTMLDetailsElement;
    rows: HTMLElement;
    label: HTMLElement;
    segment: number;
    boundary: boolean;
    completed: boolean;
    segments: {
        root: HTMLDetailsElement;
        rows: HTMLElement;
        label: HTMLElement;
    }[];
    latestMessage?: HTMLElement;
    footer?: HTMLElement;
}
export class TranscriptPresenter {
    readonly scroll: ScrollController;
    private mermaid?: MermaidController;
    private math?: MathController;
    private markdownImages?: MarkdownImagesController;
    private pendingContext = new Map<string, Row>();
    private committedContext = new Set<string>();
    private committedUsers = new Set<string>();
    private activeTurnNumber?: number;
    private renderer: StreamingRenderer;
    private turns = new Map<number, Turn>();
    private rows = new Map<string, Row>();
    private asked = new Map<string, Row>();
    private pending = new Map<string, {
        row: Row;
        buttons: HTMLButtonElement[];
        state: string;
        fullAccessButton?: HTMLButtonElement;
    }>();
    private disclosures = new Map<string, HTMLDetailsElement>();
    private saved: Record<string, boolean> = {};
    private defaults = new WeakMap<HTMLDetailsElement, boolean>();
    private choices = new WeakMap<HTMLDetailsElement, boolean>();
    private prefixRows?: Map<string, Row>;
    private prefix?: DocumentFragment;
    private prefixTurns?: Map<number, Turn>;
    private live?: {
        article: HTMLElement;
        body: HTMLElement;
        text: string;
        turn?: number;
        step?: number;
    };
    private announced?: { turn?: number; step?: number };
    private prefixScope?: {
        activeTurn?: number; live?: TranscriptPresenter['live']; announced?: TranscriptPresenter['announced'];
        prompt: string; pendingContext: Map<string, Row>; committedContext: Set<string>;
        committedUsers: Set<string>;
    };
    private messageText = new WeakMap<HTMLElement, string>();
    private disposed = false;
    private epoch = 0;
    activePrompt = '';
    constructor(private container: HTMLElement, private options: TranscriptOptions) {
        container.classList.add('companion-transcript');
        this.scroll = new ScrollController(container);
        if (container.scrollHeight - container.clientHeight - container.scrollTop > 48)
            this.scroll.mode = 'sticky';
        this.renderer = new StreamingRenderer({ render: s => options.markdown.render(s), document: container.ownerDocument, isInteracting: options.isInteracting, onLayoutChanged: body => { for (const button of body.querySelectorAll<HTMLButtonElement>('.copy-code'))
                button.disabled = !this.options.host?.copy; if (!this.options.host?.openFile)
                for (const link of body.querySelectorAll<HTMLElement>('[data-file-path]')) {
                    link.removeAttribute('href');
                    link.setAttribute('role', this.options.host?.copy ? 'button' : 'note');
                    if (this.options.host?.copy) link.tabIndex = 0;
                    else link.removeAttribute('tabindex');
                } this.layout(); this.options.onMutation?.(); void this.mermaid?.scan(body); this.math?.scan(body); this.markdownImages?.scan(); } });
        if (options.loadMath)
            this.math = new MathController(container, options.loadMath, () => this.renderer.interacting, () => { this.layout(); options.onMutation?.(); });
        if (options.loadMermaid)
            this.mermaid = new MermaidController({ load: options.loadMermaid, theme: options.optionalTheme ?? (() => 'default'), onLayoutChanged: () => { this.layout(); options.onMutation?.(); } });
        if (options.host?.loadMarkdownImage) this.markdownImages = new MarkdownImagesController(container, path => options.host!.loadMarkdownImage!(path), () => this.layout());
        container.addEventListener('click', this.click);
        container.addEventListener('keydown', this.key);
    }
    private key = (event: KeyboardEvent) => {
        const target = event.target as HTMLElement;
        if ((event.key === 'Enter' || event.key === ' ') && target?.matches('[data-file-path][role="button"]')) {
            event.preventDefault(); target.click();
        }
    };
    private click = (event: MouseEvent) => {
        const summary = (event.target as Element).closest('summary');
        const root = summary?.parentElement as HTMLDetailsElement | null;
        const key = root?.dataset.disclosureId;
        if (root?.tagName === 'DETAILS' && root.firstElementChild === summary && key
            && this.disclosures.get(key) === root && !event.defaultPrevented
            && !(event.target as Element).closest('a,button,input')) {
            this.saved[key] = !root.open;
            this.choices.set(root, !root.open);
            this.options.onViewState?.(this.viewingState);
        }
        const imageButton = (event.target as Element).closest<HTMLButtonElement>('.external-image-load');
        if (imageButton && this.container.contains(imageButton)) {
            event.preventDefault();
            const placeholder = imageButton.closest<HTMLElement>('[data-external-image]');
            const status = placeholder?.querySelector('.external-image-status');
            if (!placeholder || !status || imageButton.disabled || imageButton.hidden) return;
            let url: URL;
            try { url = new URL(placeholder.dataset.externalImage ?? ''); } catch { return; }
            if (url.protocol !== 'https:' || url.username || url.password) return;
            const image = placeholder.ownerDocument.createElement('img');
            image.className = 'external-image-preview';
            image.alt = placeholder.dataset.imageAlt ?? '';
            image.referrerPolicy = 'no-referrer';
            image.hidden = true;
            imageButton.disabled = true;
            status.textContent = ' Loading…';
            image.addEventListener('load', () => {
                image.hidden = false;
                status.textContent = '';
                imageButton.hidden = true;
                this.layout();
            }, { once: true });
            image.addEventListener('error', () => {
                image.remove();
                imageButton.disabled = false;
                status.textContent = ' Image could not be loaded.';
                this.layout();
            }, { once: true });
            placeholder.append(image);
            image.src = url.href;
            return;
        }
        const codeButton = (event.target as Element).closest('.copy-code');
        if (codeButton && this.container.contains(codeButton)) {
            event.preventDefault();
            if (this.options.host?.copy)
                this.action(() => this.options.host!.copy!(codeButton.parentElement?.dataset.mathSource ?? codeButton.parentElement?.querySelector('pre code')?.textContent ?? ''));
            return;
        }
        const target = (event.target as Element).closest<HTMLElement>('a,[data-file-path]');
        if (!target || !this.container.contains(target))
            return;
        const path = target.dataset.filePath, href = target.dataset.externalHref ?? target.getAttribute('href');
        event.preventDefault();
        if (path) {
            if (this.options.host?.openFile)
                this.action(() => { const line=this.fileLine(target.dataset.fileLine),endLine=this.fileLine(target.dataset.fileEndLine);if(endLine!==undefined&&(line===undefined||endLine<line))throw new Error('Invalid file range');return this.options.host!.openFile!(path,line,endLine); });
            else if (this.options.host?.copy)
                this.action(() => this.options.host!.copy!(path));
        }
        else if (href && /^https?:\/\//i.test(href) && this.options.host?.openExternal)
            this.action(() => this.options.host!.openExternal!(href));
    };
    refreshTheme() { return this.mermaid?.scan(this.container) ?? Promise.resolve(); }
    private fileLine(value: string | undefined) { const n = Number(value); if (value !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new Error('Invalid file location'); return value === undefined ? undefined : n; }
    private layout() { if (this.options.manageScroll !== false)
        this.scroll.onLayoutChanged(); this.options.onMutation?.(); }
    private action(fn: () => Promise<unknown>) { void Promise.resolve().then(fn).catch(() => this.options.onStatus?.('Host action failed. No action was replayed.')); }
    get viewingState() { return { ...this.saved }; }
    set viewingState(value: Record<string, boolean>) { this.saved = {}; for (const [key, v] of Object.entries(value ?? {}))
        if (typeof v === 'boolean')
            this.saved[key] = v; this.choices = new WeakMap(); for (const [key, node] of this.disclosures) {
        if (this.saved[key] !== undefined) this.choices.set(node, this.saved[key]);
        node.open = this.saved[key] ?? this.defaults.get(node) ?? false; } }
    scrollToLatest() { this.scroll.mode = 'follow'; this.layout(); }
    private node<K extends keyof HTMLElementTagNameMap>(name: K, className = '') { const node = this.container.ownerDocument.createElement(name); node.className = className; return node; }
    private append(node: Node) { (this.prefix ?? this.container).appendChild(node); if (!this.prefix)
        this.layout(); this.options.onMutation?.(); }
    private defaultOpen(root: HTMLDetailsElement, value: boolean) {
        this.defaults.set(root, value);
        root.open = this.choices.get(root) ?? value;
    }
    private disclosure(key: string, className: string) { const root = this.node('details', className); root.dataset.disclosureId = key; if ((!this.prefix || !this.disclosures.has(key)) && this.saved[key] !== undefined) this.choices.set(root, this.saved[key]); this.disclosures.set(key, root); this.defaultOpen(root, false); return root; }
    private rekeySegments(number: number, segments: Turn['segments']) {
        // Move explicit choices with retained nodes; a prepended segment must not
        // inherit the tail's former key merely because both initially used it.
        const before = JSON.stringify(this.saved);
        for (const segment of segments) {
            if (this.choices.has(segment.root)) delete this.saved[segment.root.dataset.disclosureId!];
        }
        for (const [index, segment] of segments.entries()) {
            const key = `turn:${number}${index ? `:process:${index}` : ''}`;
            segment.root.dataset.disclosureId = key;
            this.disclosures.set(key, segment.root);
            const choice = this.choices.get(segment.root);
            if (choice !== undefined) this.saved[key] = choice;
        }
        if (JSON.stringify(this.saved) !== before) this.options.onViewState?.(this.viewingState);
    }
    private visibleAssistant(article: HTMLElement, text: string, number?: number) {
        if (!text.trim() || number === undefined) return;
        const turn = (this.prefixTurns ?? this.turns).get(number);
        const preceding = turn?.segments.filter(segment => !!(segment.root.compareDocumentPosition(article) & 4)).at(-1);
        if (preceding && ![...this.pending.values()].some(pending => ['answerable', 'settling'].includes(pending.state) && preceding.rows.contains(pending.row.root))) this.defaultOpen(preceding.root, false);
        if (turn && preceding?.root === turn.root) turn.boundary = true;
        this.updateProcessLabels();
    }
    private turn(number: number) { const map = this.prefixTurns ?? this.turns; let turn = map.get(number); if (!turn) {
        const root = this.disclosure(`turn:${number}`, 'turn-process');
        root.dataset.turn = String(number);
        const header = this.node('summary');
        const chevron = this.node('span', 'chevron');
        const label = this.node('span');
        label.textContent = 'Working…';
        header.append(chevron, label);
        this.defaultOpen(root, true);
        const rows = this.node('div', 'process-rows');
        root.append(header, rows);
        turn = { root, label, rows, segment: 0, boundary: false, completed: false, segments: [{ root, rows, label }] };
        map.set(number, turn);
        this.append(root);
    } return turn; }
    private segment(number: number) { const turn = this.turn(number); if (turn.boundary || turn.root.nextElementSibling?.matches('.turn-process')) {
        turn.boundary = false;
        turn.segment++;
        const root = this.disclosure(`turn:${number}:process:${turn.segment}`, 'turn-process');
        root.dataset.turn = String(number);
        const header = this.node('summary');
        const chevron = this.node('span', 'chevron');
        const label = this.node('span');
        label.textContent = 'Working…';
        header.append(chevron, label);
        this.defaultOpen(root, true);
        const rows = this.node('div', 'process-rows');
        root.append(header, rows);
        Object.assign(turn, { root, label, rows });
        turn.segments.push({ root, label, rows });
        this.append(root);
    } return turn; }
    private row(key: string, turn: number, title: string, target?: HTMLElement) {
        const map = this.prefixRows ?? this.rows;
        let row = map.get(key);
        if (!row) {
            const kind = key.includes(':reasoning:') ? 'think' : key.includes(':status:') ? 'status'
                : key.includes(':context:') || key.startsWith('pending:') ? 'context'
                : key.includes(':retry:') ? 'retry' : 'tool';
            const root = kind === 'status' ? this.node('div', 'process-status-row') : this.disclosure(key, `process-row ${kind}`);
            root.dataset.disclosureId = key;
            root.dataset.kind = kind;
            const header = this.node('summary');
            const icon = this.node('span', 'row-icon');
            icon.textContent = kind === 'think' ? '⌘' : kind === 'context' ? '↧' : kind === 'status' ? '◌' : '○';
            const titleNode = this.node('span', 'row-title');
            titleNode.textContent = kind === 'tool' ? this.titleCase(title) : title;
            const separator = this.node('span', 'separator');
            separator.textContent = '·';
            const summary = this.node('span', 'row-summary');
            header.append(icon, titleNode, separator, summary);
            const body = this.node('pre', 'row-detail process-detail');
            if (kind === 'status') { root.append(...header.childNodes); }
            else root.append(header, body);
            row = { root, header, title: titleNode, summary, body };
            map.set(key, row);
            (target ?? this.segment(turn).rows).append(root);
        }
        return row;
    }
    private titleCase(text: string) { return text.replace(/(^|[_ -])([a-z])/g, (_, space: string, letter: string) => `${space === '_' ? ' ' : space}${letter.toUpperCase()}`); }
    private updateProcessLabels() {
        // Select one authoritative fact per turn/step before attributing it to its
        // original segment. Estimates in other segments must not duplicate usage.
        const selected = new Map<string, Row>();
        const rank = (fact: Row) => (fact.tokenBasis === 'reported' ? 2 : 0) + (fact.tokenTotal ? 1 : 0);
        for (const row of (this.prefixRows ?? this.rows).values()) {
            if (row.tokenTurn === undefined || row.tokenStep === undefined || row.tokens === undefined) continue;
            const key = `${row.tokenTurn}:${row.tokenStep}`;
            const previous = selected.get(key);
            if (!previous || rank(row) >= rank(previous)) selected.set(key, row);
        }
        const factsBySegment = new Map<HTMLElement, Row[]>();
        for (const row of selected.values()) {
            const owner = row.root.parentElement;
            if (!owner) continue;
            const facts = factsBySegment.get(owner) ?? [];
            facts.push(row); factsBySegment.set(owner, facts);
        }

        for (const turn of (this.prefixTurns ?? this.turns).values()) {
            for (const segment of turn.segments) {
                const count = (kind: string) => segment.rows.querySelectorAll(`[data-kind="${kind}"]`).length;
                const labels: string[] = [];
                if (count('think')) labels.push('Reasoning');
                else if (count('status')) labels.push('Thinking');
                const facts = factsBySegment.get(segment.rows) ?? [];
                if (facts.length) {
                    const estimated = facts.some(row => row.tokenBasis === 'estimated');
                    const tokens = facts.reduce((sum, row) => sum + row.tokens!, 0).toLocaleString('en-US');
                    labels.push(`${estimated ? '~' : ''}${tokens} ${estimated ? 'estimated' : 'reported'} tokens`);
                }
                const notes = count('think');
                if (notes) labels.push(`${notes} ${notes === 1 ? 'note' : 'notes'}`);
                const tools = count('tool'), contexts = count('context');
                if (tools) labels.push(`${tools} tool ${tools === 1 ? 'call' : 'calls'}`);
                if (contexts) labels.push(`${contexts} context ${contexts === 1 ? 'injection' : 'injections'}`);
                const retries = count('retry');
                if (retries) labels.push(`${retries} ${retries === 1 ? 'retry' : 'retries'}`);
                const approvals = new Set([...this.pending.values()].filter(pending => ['answerable', 'settling'].includes(pending.state) && segment.rows.contains(pending.row.root)).map(pending => pending.row.root));
                if (approvals.size) labels.push(`${approvals.size} approval${approvals.size === 1 ? '' : 's'} pending`);
                const failed = segment.rows.querySelectorAll('[data-kind="tool"][data-state="error"]').length;
                if (failed) labels.push(`${failed} failed`);
                const running = [...segment.rows.querySelectorAll('[data-kind="tool"][data-state="pending"]')].filter(root => !approvals.has(root as HTMLDetailsElement)).length;
                if (running && !turn.completed && segment === turn.segments.at(-1) && !turn.boundary) labels.push(`${running} running`);
                const detail = labels.join(' · ');
                const active = !turn.completed && segment === turn.segments.at(-1) && !turn.boundary;
                segment.label.textContent = segment.root.dataset.state === 'incomplete'
                    ? `Interrupted${detail ? ` · ${detail}` : ''}` : detail ? `${detail}${active ? '…' : ''}` : 'Working…';
            }
        }
    }
    private message(role: Role, text: string, time?: number, turn?: number, step?: number, images?: unknown[]) { const article = this.node('article', `message ${role}`); this.messageText.set(article, text); article.dataset.role = role; if (turn !== undefined)
        article.dataset.turn = String(turn); if (step !== undefined)
        article.dataset.assistantStep = String(step); const label = this.node('div', 'role'); label.textContent = role === 'assistant' ? 'DSH' : role === 'user' ? 'You' : 'Error'; const body = this.node('div', 'body message-body'); article.append(label, body); if (images?.length && this.options.host?.loadImage) {
        const gallery = this.node('div', 'message-images');
        for (const ref of images) {
            const image = this.node('img');
            image.alt = 'Attached image';
            this.options.host.loadImage(ref, image);
            gallery.append(image);
        }
        body.before(gallery);
    } if (role === 'assistant' && text) {
        this.renderer.update(body, text);
        this.renderer.flush(body);
    }
    else
        body.textContent = text; if (time !== undefined)
        this.timestamp(article, time);
    if (role === 'assistant' && (this.options.host?.copy || this.options.host?.copyHtml)) {
        const actions = this.node('div', 'message-copy-actions');
        if (this.options.host.copy) {
            const copy = this.node('button', 'message-copy');
            copy.type = 'button'; copy.textContent = 'Copy Markdown';
            copy.onclick = () => this.action(() => this.options.host!.copy!(this.messageText.get(article) ?? text));
            actions.append(copy);
        }
        if (this.options.host.copyHtml) {
            const copy = this.node('button', 'message-copy-html');
            copy.type = 'button'; copy.textContent = 'Copy HTML';
            copy.onclick = () => { const raw = this.messageText.get(article) ?? text; this.action(() => this.options.host!.copyHtml!(this.options.markdown.portable?.(raw) ?? this.options.markdown.render(raw), raw)); };
            actions.append(copy);
        }
        article.append(actions);
    } if (role === 'assistant' && turn !== undefined && step !== undefined && this.options.onFork) {
        const fork = this.node('button', 'message-fork');
        fork.textContent = 'Fork';
        fork.onclick = () => this.options.onFork!(turn, step);
        article.append(fork);
    } const initialTurn = turn === undefined ? undefined : (this.prefixTurns ?? this.turns).get(turn);
    // Consumption can precede step/start: a mid-turn human message may still carry
    // step 1. Only the first prompt, before any answer, belongs above the process.
    const firstProcess = initialTurn?.segments[0].root;
    const precedingPrompt = firstProcess?.previousElementSibling;
    const initialUser = role === 'user' && (step ?? 1) <= 1 && !initialTurn?.latestMessage
        && !(precedingPrompt?.matches('.message.user') && (precedingPrompt as HTMLElement).dataset.turn === String(turn));
    if (initialUser && firstProcess?.parentNode) {
        firstProcess.before(article);
    }
    else
        this.append(article); if (turn !== undefined) {
        const owner = (this.prefixTurns ?? this.turns).get(turn);
        if (owner) {
            if ((role === 'assistant' && !!text.trim()) || role === 'error' || (role === 'user' && !initialUser))
                owner.boundary = true;
            if (role === 'assistant')
                owner.latestMessage = article;
        }
    } if (role === 'assistant') this.visibleAssistant(article, text, turn);
    if (role === 'user')
        this.activePrompt = text;
    // Initial history Markdown is parsed before insertion; diagram work needs connected nodes.
    if (role === 'assistant' && article.isConnected) void this.mermaid?.scan(body);
    return { article, body, text, turn, step }; }
    private timestamp(article: HTMLElement, time: number) { let stamp = article.querySelector('time'); if (!stamp) {
        stamp = this.node('time', 'message-time');
        article.append(stamp);
    } const date = new Date(time);
    stamp.dateTime = date.toISOString();
    stamp.textContent = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
    stamp.title = `${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date)}\n${date.toISOString()}`;
    }
    event(value: unknown) {
        if (this.disposed)
            return;
        try {
            const op = decodeTranscriptEvent(value);
            if (!op)
                return;
            switch (op.type) {
                case 'reset':
                    this.reset();
                    break;
                case 'history':
                case 'userCommitted': {
                    const id = op.role === 'user' ? op.messageId : undefined;
                    if (id && this.committedUsers.has(id)) break;
                    const message = this.message(op.role, op.text, op.time, op.turn ?? (op.role === 'user' ? undefined : this.activeTurnNumber), op.step, op.images);
                    if (id) {
                        message.article.dataset.messageId = id;
                        this.committedUsers.add(id);
                    }
                    break;
                }
                case 'assistantStart':
                    this.flush();
                    if (this.live) delete this.live.article.dataset.liveAssistant;
                    this.live = undefined;
                    this.announced = { turn: op.turn ?? this.activeTurnNumber, step: op.step };
                    break;
                case 'approvalAnswerUnavailable': {
                    const pending = this.pending.get(op.text);
                    if (pending) {
                        pending.state = 'closed';
                        pending.buttons.forEach(b => b.disabled = true);
                        pending.row.badge!.textContent = 'Approval unavailable; refresh to reconcile';
                    }
                    break;
                }
                case 'assistantSnapshot':
                    if (!this.live && !op.text) break;
                    this.live ??= this.startVisibleAssistant();
                    this.live.text = op.text;
                    this.visibleAssistant(this.live.article, this.live.text, this.live.turn);
                    this.messageText.set(this.live.article, this.live.text);
                    this.renderer.update(this.live.body, op.text);

                    break;
                case 'assistantDelta':
                    if (!this.live && !op.text) break;
                    this.live ??= this.startVisibleAssistant();
                    this.live.text += op.text;
                    this.visibleAssistant(this.live.article, this.live.text, this.live.turn);
                    this.messageText.set(this.live.article, this.live.text);
                    this.renderer.update(this.live.body, this.live.text);

                    break;
                case 'assistantTime':
                    this.announced = undefined;
                    if (this.live) {
                        this.timestamp(this.live.article, op.time);
                        delete this.live.article.dataset.liveAssistant;
                        this.flush();
                        this.live = undefined;
                    }
                    break;
                case 'assistantAbandoned':
                    this.announced = undefined;
                    if (this.live?.article.dataset.liveAssistant === 'true') {
                        this.renderer.reset();
                        this.live.article.remove();
                        this.rebuildTurns();
                    }
                    this.live = undefined;
                    break;
                case 'running':
                    // Running state is not an assistant commit: a state projection can
                    // precede the final cumulative snapshot and durable timestamp.
                    if (!op.value)
                        this.flush();
                    this.options.onRunning?.(op.value);
                    break;
                case 'status':
                    this.options.onStatus?.(op.text);
                    break;
                case 'historyState':
                    this.options.onHistoryState?.(op.value);
                    break;
                case 'historyPrependStart':
                    this.flush();
                    if(this.options.manageScroll!==false)this.scroll.beginPrepend();
                    this.prefixScope = { activeTurn: this.activeTurnNumber, live: this.live, announced: this.announced, prompt: this.activePrompt, pendingContext: this.pendingContext, committedContext: this.committedContext, committedUsers: this.committedUsers };
                    this.activeTurnNumber = undefined; this.live = undefined; this.announced = undefined;
                    this.pendingContext = new Map(); this.committedContext = new Set();
                    this.prefix = this.container.ownerDocument.createDocumentFragment();
                    this.prefixTurns = new Map();
                    this.prefixRows = new Map();
                    break;
                case 'historyPrependEnd':
                    this.finishPrepend();
                    break;
                case 'process':
                    this.flush();
                    this.process(op.event);
                    break;
                case 'queue':
                    this.setPendingContext(op.items);
                    this.options.onStatus?.(`${op.items.length} queued prompt(s)`);
                    break;
                case 'compacting':
                    if (op.value)
                        this.options.onStatus?.('Compacting context…');
                    break;
                case 'compaction': {
                    const e = op.event;
                    const map = this.prefixRows ?? this.rows;
                    let row=map.get(`compaction:${e.id}`);
                    if(!row){const root=this.disclosure(`compaction:${e.id}`,'compaction process-row');const summary=this.node('summary');const body=this.node('pre','process-detail');root.append(summary,body);row={root,header:summary,title:summary,summary,body};map.set(`compaction:${e.id}`,row);this.append(root);const active=this.activeTurnNumber===undefined?undefined:(this.prefixTurns ?? this.turns).get(this.activeTurnNumber);if(active&&!active.completed)active.boundary=true;}
                    row.summary.textContent = e.type === 'interrupted' ? 'Context compaction interrupted' : 'Context compaction';
                    row.body.textContent = e.type === 'summary' ? `${e.itemCount} items · ${e.tokenCount} tokens` : typeof e.error === 'string' ? e.error : String(e.type);
                    row.root.dataset.state = String(e.type);
                    break;
                }
            }
        }
        catch (e) {
            this.options.onStatus?.(e instanceof Error ? e.message : 'Invalid session event');
        }
    }
    private finishPrepend() { if (!this.prefix)
        return; this.container.prepend(this.prefix); for (const [n, older] of this.prefixTurns ?? []) {
        const newer = this.turns.get(n);
        if (newer) {
            const first = newer.segments[0];
            const join = !older.boundary && older.root.nextElementSibling === first.root;
            if (join) {
                first.rows.prepend(...older.rows.childNodes);
                older.root.remove();
            }
            newer.segments = [...older.segments.slice(0, join ? -1 : undefined), ...newer.segments];
            newer.segment = newer.segments.length - 1;
            this.rekeySegments(n, newer.segments);
        }
        else if (!newer)
            this.turns.set(n, older);
    } for (const [key, oldRow] of this.prefixRows ?? []) {
        const retained = this.rows.get(key);
        if (retained) {
            if (key.includes(':reasoning:'))
                { retained.body.textContent = (oldRow.body.textContent ?? '') + (retained.body.textContent ?? ''); retained.summary.textContent = retained.body.textContent.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? ''; }
            if(key.includes(':tool:')) {
                retained.detail ??= oldRow.detail;
                const name=oldRow.root.dataset.toolName ?? retained.root.dataset.toolName;
                if(name)retained.root.dataset.toolName=name;
                if(!retained.badge&&oldRow.badge){retained.badge=oldRow.badge;retained.header.append(oldRow.badge);retained.panel=oldRow.panel;if(oldRow.panel)retained.root.append(oldRow.panel);}
                if(name) retained.title.textContent=this.titleCase(name);
                if (!retained.summary.textContent) retained.summary.textContent = oldRow.summary.textContent;
                if(retained.badge&&name){const subject=approvalOperation(name,retained.detail);retained.body.textContent=[subject.action,subject.target,subject.access].filter(Boolean).join('\n');}
                else if(retained.detail!==undefined)retained.body.textContent=retained.detail;
                const result=oldRow.root.querySelector('.tool-result');
                if(result&&!retained.root.querySelector('.tool-result'))retained.root.append(result);
            }
            for(const [id,row]of this.asked)if(row===oldRow)this.asked.set(id,retained);
            for(const pending of this.pending.values())if(pending.row===oldRow)pending.row=retained;
            oldRow.root.remove();
            if (retained.root instanceof this.container.ownerDocument.defaultView!.HTMLDetailsElement) this.disclosures.set(key, retained.root);
        }
        else
            this.rows.set(key, oldRow);
    } this.prefixRows = undefined; this.prefix = undefined; this.prefixTurns = undefined;
        if (this.prefixScope) { const scope = this.prefixScope; this.activeTurnNumber = scope.activeTurn; this.live = scope.live; this.announced = scope.announced; this.activePrompt = scope.prompt; this.pendingContext = scope.pendingContext; this.committedContext = scope.committedContext; this.committedUsers = scope.committedUsers; this.prefixScope = undefined; } this.updateProcessLabels(); void this.mermaid?.scan(this.container); this.math?.scan(this.container); if(this.options.manageScroll!==false)this.scroll.endPrepend(); }
    private startVisibleAssistant() {
        const identity = this.announced ?? { turn: this.activeTurnNumber };
        const live = this.message('assistant', '', undefined, identity.turn, identity.step);
        live.article.dataset.liveAssistant = 'true';
        return live;
    }
    // Removing provisional text can reconnect process segments. Derive the current
    // boundary from surviving chronological nodes, not the last event received.
    private rebuildTurns() {
        for (const [number, turn] of this.turns) {
            const segments = turn.segments.filter(segment => segment.root.parentNode);
            for (let index = 1; index < segments.length; index++) {
                const before = segments[index - 1], after = segments[index];
                if (before.root.nextElementSibling === after.root) {
                    before.rows.append(...after.rows.childNodes);
                    after.root.remove(); segments.splice(index--, 1);
                }
            }
            turn.segments = segments;
            turn.segment = segments.length - 1;
            Object.assign(turn, segments.at(-1));
            turn.latestMessage = Array.from(this.container.querySelectorAll<HTMLElement>(`article.assistant[data-turn="${number}"]`)).at(-1);
            turn.boundary = false;
            for (let next = turn.root.nextElementSibling; next; next = next.nextElementSibling) {
                if (next.matches('article,.compaction')) { turn.boundary = true; break; }
            }
            this.defaultOpen(turn.root, !turn.completed && !turn.boundary);
            this.rekeySegments(number, segments);
        }
    }
    private approvalRow(e: {
        turn: number;
        toolName: string;
        callId?: string;
    }) { const key = e.callId ? `turn:${e.turn}:tool:${e.callId}` : `turn:${e.turn}:approval:${e.toolName}`; const row = this.row(key, e.turn, e.toolName); row.root.dataset.toolName=e.toolName; if (!row.badge) {
        row.badge = this.node('span', 'approval-badge');
        row.header.append(row.badge);
        row.panel = this.node('div', 'approval-panel');
        row.panel.hidden = true;
        row.root.append(row.panel);
    } const subject = approvalOperation(e.toolName, row.detail); row.body.textContent = [subject.action, subject.target, subject.access].filter(Boolean).join('\n'); return row; }
    private process(e: ProcessOperation) {
        if (e.type === 'tool-result' && !(this.prefixRows ?? this.rows).has(`turn:${e.turn}:tool:${e.callId}`))
            return;
        const turn = this.turn(e.turn);
        // A bounded history window can begin after turn-start. Work events still
        // establish presentation scope, but old-row/retroactive updates must not
        // steal the active tail's identity.
        if (['reasoning', 'tool-call', 'context', 'retry', 'status'].includes(e.type)
            && !(e.type === 'status' && e.retroactive === true)
            && (this.activeTurnNumber === undefined || e.turn > this.activeTurnNumber))
            this.activeTurnNumber = e.turn;
        switch (e.type) {
            case 'turn-start':
                if (this.activeTurnNumber !== undefined && this.activeTurnNumber !== e.turn) {
                    if (this.live) delete this.live.article.dataset.liveAssistant;
                    this.live = undefined;
                    this.announced = undefined;
                }
                if(this.activeTurnNumber!==undefined&&this.activeTurnNumber!==e.turn){for(const [id,row]of this.pendingContext){row.root.remove();this.rows.delete(`pending:${id}`);}this.pendingContext.clear();}
                this.activeTurnNumber = e.turn;
                turn.label.textContent = 'Working…';
                break;
            case 'turn-end':
            case 'turn-incomplete':
                if (this.live?.turn === e.turn) {
                    delete this.live.article.dataset.liveAssistant;
                    this.live = undefined;
                }
                if (this.announced?.turn === e.turn) this.announced = undefined;
                turn.completed = true;
                for (const segment of turn.segments) {
                    segment.root.dataset.state = e.type === 'turn-incomplete' ? 'incomplete' : 'completed';
                    this.defaultOpen(segment.root, false);
                }
                for (const [key, row] of this.prefixRows ?? this.rows) {
                    if (key.startsWith(`turn:${e.turn}:retry:`)) {
                        const state = e.type === 'turn-incomplete' ? 'interrupted' : e.reason === 'completed' ? 'completed' : e.reason === 'error' ? 'failed' : 'cancelled';
                        row.root.dataset.state = state;
                        row.summary.textContent = `Retry ${row.retry}${row.maxRetries === undefined ? '' : ` of ${row.maxRetries}`} · ${state}`;
                        row.body.textContent = row.failure ?? '';
                    }
                }

                turn.root.dataset.state = e.type === 'turn-incomplete' ? 'incomplete' : 'completed';
                if (e.type === 'turn-end' && this.options.host?.forkAt && this.options.host.canFork?.() !== false && Number.isSafeInteger((e as unknown as {
                    seq: number;
                }).seq)) {
                    const seq = (e as unknown as {
                        seq: number;
                    }).seq;
                    const button = this.node('button', 'turn-fork fork-turn');
                    button.type = 'button'; button.textContent = 'Fork';
                    button.title = 'Fork after this turn';
                    button.setAttribute('aria-label', `Fork after turn ${e.turn}`);
                    button.onclick = () => { if (this.options.host!.canFork?.() !== false)
                        this.options.host!.forkAt!(seq); };
                    if (!turn.footer) {
                        turn.footer = this.node('div', 'turn-footer turn-summary-footer');
                        turn.footer.dataset.turn = String(e.turn);
                        if (turn.latestMessage) turn.latestMessage.append(turn.footer); else this.append(turn.footer);
                    }
                    if (!turn.footer.querySelector('.turn-fork')) turn.footer.insertBefore(button, turn.footer.querySelector('.turn-footer-clock'));
                }
                for (const [id, row] of this.pendingContext) {
                    row.root.remove();
                    this.rows.delete(`pending:${id}`);
                }
                this.pendingContext.clear();
                break;
            case 'turn-summary': {
                const summary = e.summary ?? {};
                turn.latestMessage?.querySelector('.message-time')?.remove();
                if (turn.footer) {
                    const fork = turn.footer.querySelector('.turn-fork');
                    updateTurnSummary(turn.footer, summary);
                    if (fork) turn.footer.insertBefore(fork, turn.footer.querySelector('.turn-footer-clock'));
                }
                else {
                    turn.footer = renderTurnSummary(this.container.ownerDocument, summary);
                    turn.footer.dataset.turn = String(e.turn);
                    const message = turn.latestMessage;
                    if (message) message.append(turn.footer);
                    else this.append(turn.footer);
                }
                break;
            }
            case 'reasoning': {
                const row = this.row(`turn:${e.turn}:reasoning:${e.id}`, e.turn, 'Think');
                row.body.textContent = (e.append ? row.body.textContent ?? '' : '') + e.text;
                const lines = (row.body.textContent ?? '').split('\n').map(line => line.trim()).filter(Boolean);
                row.summary.textContent = (e.append ? lines.at(-1) : lines[0]) ?? '';
                break;
            }
            case 'tool-call': {
                const key=`turn:${e.turn}:tool:${e.callId}`;
                const map=this.prefixRows??this.rows;
                const fallbackKey=`turn:${e.turn}:approval:${e.name}`;
                const fallback=map.get(fallbackKey);
                if(!map.has(key)&&fallback){map.delete(fallbackKey);map.set(key,fallback);this.disclosures.delete(fallbackKey);fallback.root.dataset.disclosureId=key;if (fallback.root.tagName === 'DETAILS') this.disclosures.set(key,fallback.root as HTMLDetailsElement);}
                const row = this.row(key, e.turn, e.name);
                row.root.dataset.toolName=e.name;
                row.root.dataset.callId = e.callId;
                row.root.dataset.state ??= 'pending';
                row.title.textContent = this.titleCase(e.name);
                row.summary.textContent = e.summary ?? '';
                row.detail = e.detail;
                if (row.badge)
                    this.approvalRow({ turn: e.turn, toolName: e.name, callId: e.callId });
                else
                    row.body.textContent = e.detail;
                break;
            }
            case 'tool-result': {
                const row = this.row(`turn:${e.turn}:tool:${e.callId}`, e.turn, 'Tool');
                const existing = row.root.querySelector<HTMLElement>('.tool-result');
                const card = !e.isError && row.root.dataset.toolName !== undefined
                    ? this.options.renderToolResult?.(row.root.dataset.toolName, e.detail)
                    : undefined;
                const result = card ?? (existing?.tagName === 'PRE' ? existing : this.node('pre', 'tool-result'));
                result.classList.add('tool-result');
                if (card === undefined) result.textContent = e.detail;
                if (!existing) row.root.append(result);
                else if (existing !== result) existing.replaceWith(result);
                row.root.dataset.state = e.isError ? 'error' : 'ok';
                break;
            }
            case 'context':
            case 'retry':
            case 'status': {
                let retroactiveRows: HTMLElement | undefined;
                if (e.type === 'status' && e.retroactive === true && turn.latestMessage?.dataset.assistantStep === String(e.step)) {
                    retroactiveRows = turn.segments.filter(segment => !!(segment.root.compareDocumentPosition(turn.latestMessage!) & 4)).at(-1)?.rows;
                }
                if (e.type === 'context' && typeof e.messageId === 'string') {
                    this.committedContext.add(e.messageId);
                    const preview = this.pendingContext.get(e.messageId);
                    if (preview) {
                        delete preview.root.dataset.state;
                        this.rows.delete(`pending:${e.messageId}`);
                        this.rows.set(`turn:${e.turn}:context:${e.id}`, preview);
                        this.pendingContext.delete(e.messageId);
                        this.segment(e.turn).rows.append(preview.root);
                    }
                }
                const row = this.row(`turn:${e.turn}:${e.type}:${e.id}`, e.turn, e.type === 'context' ? String(e.label) : e.type === 'retry' ? 'Model request retry' : 'Thinking', retroactiveRows);
                if (e.type === 'status') {
                    const total = typeof e.totalTokens === 'number';
                    if (!(row.tokenBasis === 'reported' && row.tokenTotal && e.basis === 'estimated')) {
                        row.tokens = total ? Number(e.totalTokens) : (row.tokens ?? 0) + Number(e.deltaTokens);
                        row.tokenBasis = String(e.basis);
                        row.tokenTotal = total;
                    }
                    row.tokenTurn = e.turn;
                    row.tokenStep = Number(e.step);
                    row.summary.textContent = `${row.tokenBasis === 'estimated' ? '~' : ''}${row.tokens!.toLocaleString('en-US')} reasoning tokens`;
                    row.root.dataset.statusId = e.id;
                }
                else if (e.type === 'retry') {
                    row.retry = Number(e.retry);
                    row.maxRetries = typeof e.maxRetries === 'number' ? e.maxRetries : row.maxRetries;
                    row.failure = typeof e.failure === 'string' ? e.failure : row.failure;
                    row.root.dataset.state = String(e.state);
                    row.summary.textContent = `Retry ${row.retry}${row.maxRetries === undefined ? '' : ` of ${row.maxRetries}`} · ${e.state}${e.state === 'waiting' ? ` ${Number(e.delayMs) / 1000}s` : ''}`;
                    row.body.textContent = row.failure ?? '';
                }
                else {
                    row.title.textContent = String(e.label);
                    row.summary.textContent = String(e.summary ?? 'Delivered');
                    row.body.textContent = String(e.detail ?? '');
                }
                break;
            }
            case 'approval-asked': {
                const row = this.approvalRow(e);
                row.badge!.textContent = 'Waiting for approval';
                this.asked.set(e.id, row);
                break;
            }
            case 'approval-decided': {
                const row = this.asked.get(e.id);
                if (row) {
                    row.panel?.replaceChildren();
                    if (row.panel) row.panel.hidden = true;
                    row.badge!.textContent = ({ 'allowed-once': 'Allowed once', rejected: 'Rejected', cancelled: 'Cancelled', unavailable: 'Approval unavailable' } as Record<string,string>)[e.outcome];
                    for (const [token, p] of this.pending)
                        if (p.row === row) {
                            p.buttons.forEach(b => b.disabled = true);
                            p.state = 'closed';
                            this.pending.delete(token);
                        }
                }
                break;
            }
            case 'approval-pending': {
                let p = this.pending.get(e.token);
                if (p) {
                    if (e.state === 'answerable')
                        break;
                    p.state = e.state;
                    p.buttons.forEach(b => b.disabled = true);
                    p.row.badge!.textContent = e.state === 'closed' ? 'Decision pending…' : 'Decision pending…';
                    if (e.state === 'closed') {
                        p.row.panel?.replaceChildren();
                        if (p.row.panel) p.row.panel.hidden = true;
                        this.pending.delete(e.token);
                    }
                    break;
                }
                if (e.state !== 'answerable')
                    break;
                const row = this.approvalRow(e);
                row.badge!.textContent = this.options.host?.answerApproval ? 'Waiting for approval' : 'Approval unavailable in this host';
                const buttons: HTMLButtonElement[] = [];
                p = { row, buttons, state: e.state };
                this.pending.set(e.token, p);
                const explanation = this.node('p');
                explanation.textContent = e.reason ?? 'This tool needs one-time approval.';
                row.panel!.replaceChildren(explanation);
                row.panel!.hidden = false;
                for (const [label, outcome] of [['Allow once', 'allowed-once'], ['Reject', 'rejected']] as const) {
                    const button = this.node('button');
                    button.textContent = label;
                    button.disabled = !this.options.host?.answerApproval;
                    buttons.push(button);
                    button.onclick = async () => { const pending = this.pending.get(e.token); if (!pending || pending.state !== 'answerable')
                        return; pending.state = 'settling'; buttons.forEach(b => b.disabled = true); row.badge!.textContent = 'Decision pending…'; const epoch = this.epoch; try {
                        const result = await this.options.host!.answerApproval!(e.token, outcome);
                        if (epoch !== this.epoch || this.pending.get(e.token) !== pending || pending.state === 'closed')
                            return;
                        if (result === false || (typeof result === 'object' && !result.accepted)) {
                            row.badge!.textContent = 'Approval not accepted; refresh to reconcile';
                            this.options.onStatus?.('Approval was not accepted. Refresh the session before retrying.');
                        }
                    }
                    catch {
                        if (epoch === this.epoch && this.pending.get(e.token) === pending && pending.state !== 'closed') {
                            row.badge!.textContent = 'Approval failed; refresh to reconcile';
                            this.options.onStatus?.('Approval failed. No decision was replayed.');
                        }
                    } };
                    row.panel!.append(button);
                }
                this.refreshHostCapabilities();
                if (row.root.tagName === 'DETAILS') this.defaultOpen(row.root as HTMLDetailsElement, true);
                // Reveal answerable requests by default, without overriding a manual choice.
                const processRoot = row.root.parentElement?.closest('details.turn-process');
                if (processRoot) this.defaultOpen(processRoot as HTMLDetailsElement, true);
                break;
            }
        }
        this.updateProcessLabels();
        this.layout();
    }
    /** Refresh capabilities without replaying transcript events or replacing click holders. */
    refreshHostCapabilities() {
        for (const [token, pending] of this.pending) {
            const capable = !!this.options.host?.approveWithFullAccess && this.options.host.canApproveWithFullAccess?.() === true;
            if (!pending.fullAccessButton && capable && pending.state === 'answerable') {
                const button = this.node('button');
                button.textContent = 'Full Access for this Session…';
                pending.fullAccessButton = button;
                pending.buttons.push(button);
                pending.row.panel!.append(button);
                button.onclick = async () => {
                    if (this.pending.get(token) !== pending || pending.state !== 'answerable' || !this.options.host?.approveWithFullAccess || this.options.host.canApproveWithFullAccess?.() !== true) return;
                    pending.state = 'settling';
                    pending.buttons.forEach(b => b.disabled = true);
                    pending.row.badge!.textContent = 'Decision pending…';
                    const epoch = this.epoch;
                    try {
                        const result = await this.options.host.approveWithFullAccess(token);
                        if (epoch !== this.epoch || this.disposed || this.pending.get(token) !== pending || pending.state !== 'settling') return;
                        if (result?.status === 'cancelled') {
                            pending.state = 'answerable';
                            pending.buttons.forEach(b => b.disabled = !this.options.host?.answerApproval);
                            pending.row.badge!.textContent = 'Waiting for approval';
                            this.refreshHostCapabilities();
                        } else if (result?.status !== 'accepted') {
                            pending.row.badge!.textContent = result?.status === 'permission-changed-approval-unavailable'
                                ? 'Full Access enabled; request no longer available. Refresh to reconcile.'
                                : result?.status === 'permission-state-unknown'
                                    ? 'Permission state unknown; refresh to reconcile'
                                    : 'Approval unavailable; refresh to reconcile';
                        }
                    } catch {
                        if (epoch === this.epoch && !this.disposed && this.pending.get(token) === pending && pending.state === 'settling')
                            pending.row.badge!.textContent = 'Permission state unknown; refresh to reconcile';
                    }
                };
            }
            if (pending.fullAccessButton) {
                pending.fullAccessButton.hidden = !capable;
                pending.fullAccessButton.disabled = pending.state !== 'answerable' || !capable;
            }
        }
    }
    get pendingContextIds() { return new Set([...this.pendingContext.keys(), ...this.committedUsers]); }
    get activeTurn() { return this.activeTurnNumber; }
    setPendingContext(items: Record<string, unknown>[]) { if (this.activeTurnNumber === undefined || this.turns.get(this.activeTurnNumber)?.completed)
        return; for (const item of items) {
        if (!['steering','context'].includes(String(item.placement)) || typeof item.id !== 'string' || this.committedContext.has(item.id))
            continue;
        // Human messages enter the transcript only through durable user commits.
        if (item.sourceKind === 'user') continue;
        if (this.pendingContext.has(item.id))
            continue;
        const row = this.row(`pending:${item.id}`, this.activeTurnNumber, String(item.contextLabel ?? 'Context update'));
        this.disclosures.delete(`pending:${item.id}`);
        row.root.dataset.disclosureId = `agent-message:${item.id}`;
        row.root.classList.add('agent-message');
        if (row.root.tagName === 'DETAILS') this.disclosures.set(`agent-message:${item.id}`,row.root as HTMLDetailsElement);
        row.body.textContent = String(item.text ?? '');
        row.summary.textContent = 'Waiting for next Step';
        row.root.dataset.state = 'pending';
        this.pendingContext.set(item.id, row);
    } // Inbox removal can precede the durable context commit. Keep these provisional
        // identities until commitment, turn settlement, or reset.
        this.updateProcessLabels();
    }
    flush() { this.renderer.flush(); this.updateProcessLabels(); }
    reset() { this.epoch++; this.mermaid?.reset(); this.markdownImages?.reset(); this.pendingContext.clear(); this.committedContext.clear(); this.committedUsers.clear(); this.activeTurnNumber = undefined; this.renderer.reset(); this.math?.reset(); this.container.replaceChildren(); this.turns.clear(); this.rows.clear(); this.asked.clear(); this.pending.clear(); this.disclosures.clear(); this.prefix = undefined; this.prefixTurns = undefined; this.prefixRows = undefined; this.live = undefined; this.announced = undefined; this.prefixScope = undefined; this.activePrompt = ''; this.scroll.reset(); this.options.onRunning?.(false); }
    dispose() { if (this.disposed)
        return; this.reset(); this.disposed = true; this.renderer.dispose(); this.math?.dispose(); this.mermaid?.dispose(); this.markdownImages?.dispose(); this.scroll.dispose(); this.container.removeEventListener('click', this.click); this.container.removeEventListener('keydown', this.key); }
}
