import { canSteerQueued, projectQueueDock, type QueueItem, type PendingSubmission } from '../../../ui/chat/src/queue';
import { record } from './protocol';
export interface QueueHost {
  request(operation: string, payload: Record<string, unknown>): Promise<unknown>;
  status(text: string): void;
  draftChanged(): void;
  changed?(): void;
}
interface RemoteQueueItem extends QueueItem { textOnly?: boolean; takeBackAvailable?: boolean; }
function queueItem(value: unknown): RemoteQueueItem | undefined {
  if (!record(value) || typeof value.id !== 'string' || !value.id || value.id.length > 256
    || typeof value.text !== 'string' || value.text.length > 65536
    || !['queued', 'steering', 'context'].includes(String(value.placement))
    || !['user', 'agent-message', 'other'].includes(String(value.sourceKind))) return;
  if (value.requestId !== undefined && (typeof value.requestId !== 'string' || value.requestId.length > 256)) return;
  if (value.images !== undefined && (!Array.isArray(value.images) || value.images.length > 64)) return;
  return { id: value.id, text: value.text, placement: String(value.placement), sourceKind: String(value.sourceKind),
    ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}),
    ...(typeof value.contextLabel === 'string' ? { contextLabel: value.contextLabel.slice(0, 256) } : {}),
    textOnly: value.textOnly !== false, takeBackAvailable: value.takeBackAvailable !== false,
    hasImages: value.hasImages === true, images: Array.isArray(value.images) ? value.images.map(() => ({})) : [] };
}
/** A projection of backend-confirmed inbox state, never an offline replay queue. */
export class QueueController {
  private items: RemoteQueueItem[] = [];
  private submissions = new Map<string, PendingSubmission>();
  private suppressed = new Set<string>();
  suppressContext(ids: ReadonlySet<string>) { this.suppressed = new Set(ids); this.render(); }
  private committed = new Set<string>();
  private removed = new Set<string>();
  private ready = false;
  private active = false;
  private epoch = 0;
  private actions = 0;
  private withdrawn: string[] = [];
  capabilities = { queue: false, steering: false, stopClearsQueue: false };
  constructor(private root: HTMLElement, private composer: HTMLTextAreaElement, private host: QueueHost) { this.render(); }
  get pending() { return this.actions; }
  get running() { return this.active; }
  get hasQueue() { return this.projection().items.length > 0; }
  connection(ready: boolean) { if (!ready && this.ready) this.epoch++; this.ready = ready; this.render(); }
  runningState(value: boolean) { this.active = value; this.render(); }
  reset() { this.epoch++; this.items = []; this.submissions.clear(); this.committed.clear(); this.removed.clear(); this.capabilities = { queue: false, steering: false, stopClearsQueue: false }; this.active = false; this.render(); }
  accepted(requestId: string, text: string, mode: 'queue' | 'steer') { if (!this.committed.has(requestId)) this.submissions.set(requestId, { requestId, text, mode }); this.render(); }
  event(value: unknown) {
    if (!record(value)) return;
    const args = Array.isArray(value.args) ? value.args : [];
    if (value.type === 'reset') { const capabilities = this.capabilities; this.reset(); this.capabilities = capabilities; }
    if (value.type === 'remoteCapabilities' && record(args[0])) for (const key of ['queue', 'steering', 'stopClearsQueue'] as const) this.capabilities[key] = args[0][key] === true;
    if (value.type === 'queue' && Array.isArray(args[0])) this.items = args[0].slice(0, 512).map(queueItem).filter((item): item is RemoteQueueItem => item !== undefined);
    if (value.type === 'userCommitted') {
      if (typeof args[0] === 'string') { this.committed.add(args[0]); this.submissions.delete(args[0]); }
      for (const candidate of args) if (record(candidate) && typeof candidate.requestId === 'string') { this.committed.add(candidate.requestId); this.submissions.delete(candidate.requestId); }
    }
    this.render();
  }
  private retire(item: { id?: unknown; requestId?: unknown }) {
    if (typeof item.id === 'string') this.removed.add(item.id);
    if (typeof item.requestId === 'string') { this.submissions.delete(item.requestId); this.committed.add(item.requestId); }
  }
  private projection() { return projectQueueDock(this.items.filter(item => !this.suppressed.has(item.id)),  this.submissions.values(), this.committed, this.removed); }
  private async action(op: string, payload: Record<string, unknown>, settle: (result: unknown) => void) {
    if (!this.ready || this.actions) return;
    const owner = this.epoch; this.actions++; this.render();
    try { const result = await this.host.request(op, payload); if (owner === this.epoch && this.ready) settle(result); }
    catch (error) { if (owner === this.epoch) this.host.status(error instanceof Error ? error.message : 'Queue action failed'); }
    finally { this.actions--; this.render(); }
  }
  async stop() {
    await this.action('session.stop', {}, result => {
      if (!this.capabilities.stopClearsQueue) { this.host.status('Stop requested; queue clearing is unsupported by this runtime.'); return; }
      if (!record(result) || !Array.isArray(result.removed) || result.removed.length > 512
        || typeof result.failed !== 'number' || !Number.isSafeInteger(result.failed) || result.failed < 0
        || typeof result.cancelFailed !== 'boolean') throw new Error('Stop outcome indeterminate. Check the queue before retrying.');
      const removed = result.removed.map(queueItem);
      if (removed.some(item => item === undefined)) throw new Error('Stop outcome indeterminate. Check the queue before retrying.');
      for (const item of removed) this.retire(item!);
      const failed = result.failed;
      this.host.status(failed || result.cancelFailed ? `Stop partially failed: ${failed} queue removal(s) failed${result.cancelFailed ? '; cancellation failed' : ''}.` : 'Stopped and cleared queue.');
    });
  }
  private remove(item: RemoteQueueItem, takeBack: boolean) {
    if (takeBack && this.composer.value !== '') { this.host.status('Clear or save your draft before taking back a message.'); return; }
    const draft = this.composer.value;
    void this.action('session.queue.remove', { itemId: item.id, takeBack }, result => {
      const removed = queueItem(result);
      if (!removed || removed.id !== item.id) throw new Error('Queue removal outcome indeterminate.');
      this.retire(removed);
      if (takeBack && typeof removed.text === 'string') {
        if (this.composer.value === draft) { this.composer.value = removed.text; this.host.draftChanged(); }
        else { this.withdrawn.push(removed.text); this.host.status('Draft changed. Withdrawn text retained below the queue.'); }
      }
    });
  }
  private render() {
    const doc = this.root.ownerDocument, projection = this.projection(); this.root.replaceChildren();
    for (const projected of projection.items) {
      const item = projected as RemoteQueueItem & { state: string };
      const row = doc.createElement('div'); row.className = 'queue-item queue-row';
      const text = doc.createElement('span'); text.textContent = `${item.state}: ${item.text ?? ''}`; row.append(text);
      const button = (label: string, action: () => void) => { const b = doc.createElement('button'); b.textContent = label; b.disabled = !this.ready || !!this.actions; b.onclick = action; row.append(b); };
      if (item.id && item.sourceKind === 'user' && this.capabilities.queue) {
        button('Remove', () => this.remove(item, false));
        if (item.id === projection.lastQueuedId && item.textOnly !== false && item.takeBackAvailable !== false && !item.images?.length && !item.hasImages) button('Take back', () => this.remove(item, true));
        if (this.capabilities.steering && canSteerQueued(item, this.active)) {
          button('Steer', () => {
            void this.action('session.queue.steer', { itemId: item.id }, result => {
              if (!record(result) || result.accepted !== true) throw new Error('Steering outcome indeterminate.');
            });
          });
        }
      }
      this.root.append(row);
    }
    for (const text of this.withdrawn) {
      const row = doc.createElement('div'), content = doc.createElement('span'), append = doc.createElement('button'); content.textContent = text; append.textContent = 'Append withdrawn text';
      append.onclick = () => { this.composer.value += `${this.composer.value ? '\n' : ''}${text}`; this.withdrawn.splice(this.withdrawn.indexOf(text), 1); this.host.draftChanged(); this.render(); }; row.append(content, append); this.root.append(row);
    }
    this.host.changed?.();
  }
}
