export type TabStatus = 'running' | 'finished' | 'seen' | 'error';

/** Projects the latest DSH Turn completion and a locally acknowledged presentation watermark. */
export class TabStatusProjection {
  private running = false;
  private backgroundActive = false;
  private latestEnd = 0;
  private failed = false;

  constructor(private seenThrough: number = 0, private backgroundPending = false) {}

  /** A finished root Turn is not ready to acknowledge while owned work is still active. */
  setBackgroundActive(active: boolean): void {
    this.backgroundPending = false;
    this.backgroundActive = active;
  }

  setRunning(running: boolean): void {
    this.running = running;
  }

  end(time: number, reason: string): void {
    if (!Number.isSafeInteger(time) || time <= 0 || time < this.latestEnd) return;
    this.latestEnd = time;
    this.failed = reason === 'error';
  }

  acknowledge(): number | undefined {
    if (this.running || this.backgroundActive || this.backgroundPending || this.latestEnd <= this.seenThrough) return undefined;
    this.seenThrough = this.latestEnd;
    return this.seenThrough;
  }

  get status(): TabStatus {
    if (this.running || this.backgroundActive) return 'running';
    if (this.backgroundPending || this.latestEnd <= this.seenThrough) return 'seen';
    return this.failed ? 'error' : 'finished';
  }
}
