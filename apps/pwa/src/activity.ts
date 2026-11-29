import { decodeTranscriptEvent, type TranscriptOperation } from '../../../ui/chat/src/contracts';

export type ConnectionPhase = 'connecting' | 'reconnecting' | 'login' | 'connected';
export type ActivityState = ConnectionPhase | 'no-session' | 'compacting' | 'approval' | 'tools' | 'waiting' | 'thinking' | 'streaming';
export interface ActivityPresentation { state: ActivityState; text: string; busy: boolean }
/** Disposable presentation facts only; running and compaction remain DSH-owned. */
export class ActivityController {
  private running = false;
  private compacting = false;
  private turn = 0;
  private phase: 'waiting' | 'thinking' | 'streaming' = 'waiting';
  private tools = new Map<string, string>();
  private approvals = new Map<string, { turn: number; callKey?: string }>();
  private asked = new Map<string, string>();
  private terminal = false;
  private settledCalls = new Set<string>();
  private settledTokens = new Set<string>();
  private settledApprovalCalls = new Set<string>();
  private remember(set: Set<string>, key: string) {
    if (set.size >= 1024 && !set.has(key)) set.delete(set.values().next().value!);
    set.add(key);
  }
  private clearPending() {
    this.tools.clear(); this.approvals.clear(); this.asked.clear();
    this.settledCalls.clear(); this.settledTokens.clear(); this.settledApprovalCalls.clear();
  }
  private retireApproval(callKey: string) {
    let retired = false;
    for (const [token, approval] of this.approvals) if (approval.callKey === callKey) { this.approvals.delete(token); this.remember(this.settledTokens, token); retired = true; }
    return retired;
  }
  private prepend = false;
  reset() { this.running = false; this.compacting = false; this.turn = 0; this.terminal = false; this.phase = 'waiting'; this.clearPending(); this.prepend = false; }
  event(value: unknown) {
    let op: TranscriptOperation | undefined;
    try { op = decodeTranscriptEvent(value); } catch { return; }
    if (!op) return;
    if (op.type === 'reset') { this.reset(); return; }
    if (op.type === 'historyPrependStart') { this.prepend = true; return; }
    if (op.type === 'historyPrependEnd') { this.prepend = false; return; }
    if (this.prepend) return;
    if (op.type === 'running') {
      if (op.value && !this.running) this.terminal = false;
      this.running = op.value;
      if (!op.value) { this.clearPending(); this.phase = 'waiting'; }
    } else if (op.type === 'compacting') this.compacting = op.value;
    else if (op.type === 'assistantDelta' || op.type === 'assistantSnapshot') { if (op.text.trim()) this.phase = 'streaming'; }
    else if (op.type === 'assistantTime' || op.type === 'assistantAbandoned') this.phase = 'waiting';
    else if (op.type === 'process') {
      const e = op.event;
      if (e.turn < this.turn) return;
      if (e.turn > this.turn) { this.turn = e.turn; this.terminal = false; this.clearPending(); this.phase = 'waiting'; }
      const key = 'callId' in e && e.callId ? `${e.turn}:${e.callId}` : undefined;
      switch (e.type) {
        case 'reasoning': this.phase = 'thinking'; break;
        case 'status': if (e.retroactive !== true) this.phase = 'thinking'; break;
        case 'tool-call':
          if (key && this.settledCalls.has(key)) break;
          if (key && this.tools.size < 1024) this.tools.set(key, e.name.slice(0, 256));
          this.phase = 'waiting'; break;
        case 'tool-result':
          if (key) {
            this.remember(this.settledCalls, key);
            const completed = this.tools.delete(key), approvalRetired = this.retireApproval(key);
            if (completed || approvalRetired) this.phase = 'waiting';
          }
          break;
        case 'approval-asked':
          if (key && this.asked.size < 1024) this.asked.set(`${e.turn}:${e.id}`, key);
          break;
        case 'approval-decided': {
          const id = `${e.turn}:${e.id}`, callKey = this.asked.get(id);
          if (callKey) {
            this.remember(this.settledApprovalCalls, callKey); this.retireApproval(callKey);
            if (e.outcome !== 'allowed-once') {
              this.tools.delete(callKey); this.remember(this.settledCalls, callKey); this.phase = 'waiting';
            }
          }
          this.asked.delete(id);
          break;
        }
        case 'approval-pending':
          if (e.state === 'closed') { this.approvals.delete(e.token); this.remember(this.settledTokens, e.token); }
          else if (this.settledTokens.has(e.token) || (key && (this.settledCalls.has(key) || this.settledApprovalCalls.has(key)))) break;
          else if (this.approvals.size < 1024) this.approvals.set(e.token, { turn: e.turn, callKey: key });
          break;
        case 'turn-end': case 'turn-incomplete': this.terminal = true; this.clearPending(); this.phase = 'waiting'; break;
      }
    }
  }
  presentation(connection: ConnectionPhase, attached: boolean): ActivityPresentation {
    if (connection !== 'connected') return { state: connection, text: connection === 'login' ? 'Login required' : connection === 'connecting' ? 'Connecting…' : 'Reconnecting…', busy: connection !== 'login' };
    if (!attached) return { state: 'no-session', text: 'Choose a session', busy: false };
    if (this.compacting) return { state: 'compacting', text: 'Compacting context…', busy: true };
    if (!this.running || this.terminal) return { state: 'connected', text: 'Connected', busy: false };
    if (this.approvals.size) return { state: 'approval', text: 'Waiting for approval', busy: false };
    if (this.tools.size) return { state: 'tools', text: this.tools.size === 1 ? `Running ${[...this.tools.values()][0]}` : `Running ${this.tools.size} tools`, busy: true };
    return { state: this.phase, text: this.phase === 'thinking' ? 'Thinking…' : this.phase === 'streaming' ? 'Receiving response…' : 'Waiting for model…', busy: true };
  }
}

export function renderActivity(root: HTMLElement, presentation: ActivityPresentation) {
  if (root.dataset.state !== presentation.state) root.dataset.state = presentation.state;
  const label = root.querySelector<HTMLElement>('[data-activity-label]');
  if (label) {
    if (label.textContent !== presentation.text) label.textContent = presentation.text;
    if (label.title !== presentation.text) label.title = presentation.text;
  }
  const spinner = root.querySelector<HTMLElement>('[data-activity-spinner]');
  if (spinner && spinner.hidden !== !presentation.busy) spinner.hidden = !presentation.busy;
}
