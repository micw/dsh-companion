export type TabStatus = 'running' | 'finished' | 'seen' | 'error';

/** Projects the latest DSH Turn completion and a locally acknowledged presentation watermark. */
export class TabStatusProjection {
  private running = false;
  private backgroundActive = false;
  private goalArmed = false;
  private latestEnd = 0;
  private failed = false;

  constructor(private seenThrough: number = 0, private backgroundPending = false, private goalPending = false) {}

  /** A durable active goal alone cannot continue after a restart. */
  setGoal(phase: 'active' | 'paused' | 'blocked' | 'complete' | undefined, activation: 'armed' | 'disarmed' | 'unknown'): void {
    this.goalPending = phase === 'active' && activation === 'unknown';
    this.goalArmed = phase === 'active' && activation === 'armed';
  }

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
    if (this.status === 'running' || this.status === 'seen') return undefined;
    this.seenThrough = this.latestEnd;
    return this.seenThrough;
  }

  get status(): TabStatus {
    if (this.running || this.backgroundActive || this.goalArmed) return 'running';
    if (this.backgroundPending || this.goalPending || this.latestEnd <= this.seenThrough) return 'seen';
    return this.failed ? 'error' : 'finished';
  }
}
