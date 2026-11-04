export interface UpdateOptions {
  updateButton?: HTMLButtonElement;
  version?: string;
  beforeReload?: () => boolean | Promise<boolean>;
  reload?: () => void;
  status?: (text: string) => void;
}

const validVersion = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value);
const timeoutMs = 10_000;

/** Checks public shell metadata only. Activation is always an explicit, draft-safe action. */
export class UpdateController {
  private registration?: ServiceWorkerRegistration;
  private available = false;
  private networkUpdate = false;
  private applying = false;
  private awaitingController = false;
  private reloaded = false;
  private disposed = false;
  private checking = false;
  private interval?: ReturnType<typeof setInterval>;
  private activationTimer?: ReturnType<typeof setTimeout>;
  private abort?: AbortController;
  private cleanups: (() => void)[] = [];
  constructor(private options: UpdateOptions = {}) {
    if (options.updateButton) {
      options.updateButton.hidden = true;
      this.listen(options.updateButton, 'click', () => { void this.apply().catch(() => this.failed()); });
    }
  }
  private listen(target: EventTarget, type: string, handler: () => void) {
    target.addEventListener(type, handler);
    this.cleanups.push(() => target.removeEventListener(type, handler));
  }
  private report(text: string) {
    if (this.options.updateButton) this.options.updateButton.title = text;
    try { this.options.status?.(text); } catch { /* Status rendering must not affect activation. */ }
  }
  private render() {
    const button = this.options.updateButton;
    if (button) { button.hidden = !this.available; button.disabled = this.applying; }
  }
  private waiting() {
    if (this.registration?.waiting && navigator.serviceWorker.controller) {
      this.available = true;
      this.render();
    }
  }
  async start(registration?: ServiceWorkerRegistration): Promise<void> {
    if (this.disposed) return;
    this.registration = registration;
    if (registration) {
      const watchInstalling = () => {
        const worker = registration.installing;
        if (worker) this.listen(worker, 'statechange', () => this.waiting());
        this.waiting();
      };
      this.listen(registration, 'updatefound', watchInstalling);
      watchInstalling();
      this.listen(navigator.serviceWorker, 'controllerchange', () => {
        if (this.awaitingController && this.applying) this.finishReload();
        else this.waiting();
      });
    }
    this.listen(document, 'visibilitychange', () => { if (!document.hidden) void this.check(); });
    this.listen(window, 'online', () => { void this.check(); });
    this.listen(window, 'pagehide', () => this.dispose());
    this.interval = setInterval(() => { void this.check(); }, 60_000);
    // Node test runners should not be held open; browsers return a numeric timer ID.
    (this.interval as unknown as { unref?: () => void }).unref?.();
    await this.check();
  }
  async check(): Promise<void> {
    if (this.disposed || this.checking || document.hidden) return;
    this.checking = true;
    const abort = this.abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error('Update check timed out')); }, timeoutMs);
    });
    try {
      await Promise.race([Promise.all([
        this.registration?.update().catch(() => { this.report('Unable to check for updates. Try again when online.'); }),
        (async () => {
          const response = await fetch('./version.json', { cache: 'no-store', credentials: 'same-origin', signal: abort.signal });
          if (!response.ok) throw new Error('Update metadata unavailable');
          const data: unknown = await response.json();
          const version = data && typeof data === 'object' ? Reflect.get(data, 'version') : undefined;
          if (!validVersion(version)) throw new Error('Invalid update metadata');
          if (!this.disposed && validVersion(this.options.version) && version !== this.options.version) {
            this.networkUpdate = this.available = true;
            this.render();
          }
        })(),
      ]), deadline]);
      if (!this.disposed) this.waiting();
    } catch { if (!this.disposed) this.report('Unable to check for updates. Try again when online.'); }
    finally { clearTimeout(timer); this.checking = false; if (this.abort === abort) this.abort = undefined; }
  }
  private failed() {
    if (this.disposed) return;
    this.awaitingController = this.applying = false;
    clearTimeout(this.activationTimer);
    this.render();
    this.report('Update could not be applied. Save your draft and try again.');
  }
  private finishReload() {
    if (this.disposed || this.reloaded) return;
    this.reloaded = true;
    this.awaitingController = false;
    clearTimeout(this.activationTimer);
    (this.options.reload ?? (() => window.location.reload()))();
  }
  private async apply() {
    if (this.disposed || !this.available || this.applying || this.reloaded) return;
    this.applying = true;
    this.render();
    try {
      if (this.options.beforeReload && !await this.options.beforeReload()) {
        this.applying = false;
        this.render();
        if (this.options.updateButton) this.options.updateButton.title = 'Finish the current action and save your draft before updating. Then try again.';
        return;
      }
      if (this.disposed) return;
      const waiting = this.registration?.waiting;
      if (waiting && navigator.serviceWorker.controller) {
        this.awaitingController = true;
        this.activationTimer = setTimeout(() => this.failed(), timeoutMs);
        waiting.postMessage({ type: 'ACTIVATE_UPDATE' });
      } else if (this.networkUpdate) this.finishReload();
      else this.failed();
    } catch { this.failed(); }
  }
  dispose() {
    this.disposed = true;
    this.abort?.abort();
    clearInterval(this.interval);
    clearTimeout(this.activationTimer);
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
}
