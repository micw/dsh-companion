import { record } from './protocol';

interface HistoryScrollOptions {
  scroll: { mode: 'follow' | 'sticky' };
  scrollToLatest(): void;
  requestHistory(): Promise<unknown>;
  onError(): void;
}

/** Read-only pagination and overlay policy. TranscriptPresenter owns follow and prepend anchors. */
export class HistoryScrollCoordinator {
  private epoch = 0;
  private connected = false;
  private hasMore = false;
  private prepending = false;
  private pending?: { ack: boolean; state: boolean; bracket: boolean; ended: boolean };
  private armed = false;
  private pointer = false;
  private touchY?: number;
  private lastTop: number;
  private observer?: ResizeObserver;
  private disposed = false;
  constructor(private root: HTMLElement, private button: HTMLButtonElement, private options: HistoryScrollOptions) {
    this.lastTop = root.scrollTop;
    root.addEventListener('wheel', this.wheel, { passive: true });
    root.addEventListener('keydown', this.key);
    root.addEventListener('touchstart', this.touchStart, { passive: true });
    root.addEventListener('touchmove', this.touchMove, { passive: true });
    root.addEventListener('pointerdown', this.pointerDown);
    root.ownerDocument.addEventListener('pointerup', this.pointerUp);
    root.ownerDocument.addEventListener('pointercancel', this.pointerUp);
    root.addEventListener('scroll', this.scrolled, { passive: true });
    button.addEventListener('click', this.latest);
    root.ownerDocument.defaultView?.addEventListener('resize', this.layout);
    const Observer = root.ownerDocument.defaultView?.ResizeObserver;
    if (Observer) { this.observer = new Observer(this.layout); this.observer.observe(root); }
    this.layout();
  }
  reset(): void {
    this.epoch++; this.hasMore = false; this.prepending = false; this.pending = undefined;
    this.armed = false; this.pointer = false; this.touchY = undefined; this.lastTop = this.root.scrollTop;
    this.layout();
  }
  connection(value: boolean): void { this.connected = value; if (!value) this.reset(); }
  historyState(hasMore: boolean): void {
    this.hasMore = hasMore;
    if (this.pending) { this.pending.state = true; this.settle(); }
  }
  beforeEvent(value: unknown): void {
    if (!record(value)) return;
    if (value.type === 'reset') this.reset();
    if (value.type === 'historyPrependStart') {
      this.prepending = true; this.armed = false;
      if (this.pending) { this.pending.bracket = true; this.pending.ended = false; }
    }
  }
  afterEvent(value: unknown): void {
    if (record(value) && value.type === 'historyPrependEnd') {
      this.prepending = false; this.lastTop = this.root.scrollTop;
      if (this.pending) this.pending.ended = true;
      this.settle();
    }
    this.layout();
  }
  layout = (): void => {
    this.button.hidden = this.root.scrollHeight - this.root.clientHeight - this.root.scrollTop <= 48;
  };
  private settle(): void {
    const request = this.pending;
    if (request?.ack && request.state && (!request.bracket || request.ended)) this.pending = undefined;
  }
  private editable(event: Event): boolean {
    return !!(event.target as Element | null)?.closest('input,textarea,select,[contenteditable="true"],[role="dialog"]');
  }
  private upward(): void {
    if (this.prepending || this.pending) return;
    this.armed = true; this.tryLoad();
  }
  private tryLoad(): void {
    if (this.disposed || !this.connected || !this.hasMore || !this.armed || this.prepending || this.pending || this.options.scroll.mode !== 'sticky' || this.root.scrollTop > 480) return;
    this.armed = false;
    const owner = this.epoch;
    const request: NonNullable<HistoryScrollCoordinator['pending']> = { ack: false, state: false, bracket: false, ended: false };
    this.pending = request;
    void Promise.resolve().then(() => {
      if (owner !== this.epoch || this.disposed) return;
      return this.options.requestHistory();
    }).then(() => {
      if (owner !== this.epoch || this.pending !== request || this.disposed) return;
      request.ack = true; this.settle();
    }, () => {
      if (owner !== this.epoch || this.pending !== request || this.disposed) return;
      this.pending = undefined; this.armed = false; this.options.onError();
    });
  }
  private wheel = (event: WheelEvent): void => { if (!this.editable(event)) { if (event.deltaY < 0) this.upward(); else if (event.deltaY > 0) this.armed = false; } };
  private key = (event: KeyboardEvent): void => {
    if (this.editable(event)) return;
    if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) this.upward();
    else this.armed = false;
  };
  private touchStart = (event: TouchEvent): void => { this.touchY = this.editable(event) ? undefined : event.touches[0]?.clientY; };
  private touchMove = (event: TouchEvent): void => {
    const y = event.touches[0]?.clientY;
    if (y !== undefined && this.touchY !== undefined) { if (y > this.touchY) this.upward(); else if (y < this.touchY) this.armed = false; }
    this.touchY = y;
  };
  private pointerDown = (event: PointerEvent): void => {
    // Native scrollbar events target the scroll root, not a transcript child.
    this.pointer = event.target === this.root && event.button === 0;
    this.lastTop = this.root.scrollTop;
  };
  private pointerUp = (): void => { this.pointer = false; };
  private scrolled = (): void => {
    const top = this.root.scrollTop;
    if (!this.prepending && this.pointer && top < this.lastTop) { this.options.scroll.mode = 'sticky'; this.upward(); }
    else if (!this.prepending && this.pointer && top > this.lastTop && this.root.scrollHeight - this.root.clientHeight - top <= 24) { this.options.scroll.mode = 'follow'; this.armed = false; }
    else if (!this.prepending && top < this.lastTop) this.tryLoad();
    this.lastTop = top; this.layout();
  };
  private latest = (): void => { this.armed = false; this.options.scrollToLatest(); this.layout(); };
  dispose(): void {
    this.disposed = true; this.reset(); this.observer?.disconnect();
    this.root.removeEventListener('wheel', this.wheel); this.root.removeEventListener('keydown', this.key);
    this.root.removeEventListener('touchstart', this.touchStart); this.root.removeEventListener('touchmove', this.touchMove);
    this.root.removeEventListener('pointerdown', this.pointerDown); this.root.removeEventListener('scroll', this.scrolled);
    this.root.ownerDocument.removeEventListener('pointerup', this.pointerUp); this.root.ownerDocument.removeEventListener('pointercancel', this.pointerUp);
    this.root.ownerDocument.defaultView?.removeEventListener('resize', this.layout); this.button.removeEventListener('click', this.latest);
  }
}
