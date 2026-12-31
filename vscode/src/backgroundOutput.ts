import type { DshBackgroundItem, DshClient } from './dshClient';

/** A panel may inspect only one currently advertised job of its own Session. */
export class BackgroundOutput {
  private allowed = new Set<string>();
  private current?: { id: string; release?: () => void };
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: string;

  constructor(private readonly deliver: (id: string, text: string) => void) {}

  update(items: readonly DshBackgroundItem[]): void {
    this.allowed = new Set(items.filter(item => item.kind !== 'agent' && item.canFollow === true).map(item => item.id));
    if (this.current && !this.allowed.has(this.current.id)) this.close();
  }

  receive(message: unknown, client: Pick<DshClient, 'watchJobOutput'> | undefined): boolean {
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || Reflect.get(message, 'type') !== 'watchBackgroundOutput') return false;
    if (Object.keys(message).length !== 2 || !Object.hasOwn(message, 'id')) return true;
    const id: unknown = Reflect.get(message, 'id');
    if (id === null) this.close();
    if (!client || typeof id !== 'string' || id.length > 512 || !this.allowed.has(id) || this.current?.id === id) return true;
    this.close();
    const current: { id: string; release?: () => void } = { id };
    this.current = current;
    try {
      current.release = client.watchJobOutput(id, text => {
        if (this.current !== current) return;
        // Frames replace the tail. Coalesce bursts rather than queueing every chunk for VS Code.
        this.pending = text;
        this.timer ??= setTimeout(() => {
          this.timer = undefined;
          if (this.current === current && this.pending !== undefined) this.deliver(id, this.pending);
          this.pending = undefined;
        }, 80);
      });
    } catch {
      this.close();
      this.deliver(id, 'Output unavailable.');
    }
    return true;
  }

  close(): void {
    const previous = this.current;
    this.current = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    previous?.release?.();
  }
}
