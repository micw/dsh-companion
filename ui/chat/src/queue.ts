/** Shared queue semantics; DSH remains the canonical inbox authority. */
export interface QueueItem {
  id: string; requestId?: string; placement: string; sourceKind?: string;
  contextLabel?: string; text?: string; images?: unknown[]; hasImages?: boolean;
}
export function isHumanSteering(item: Pick<QueueItem, 'sourceKind' | 'placement'> | undefined): boolean {
  return item?.sourceKind === 'user' && item.placement === 'steering';
}

export function steeringFirst<T>(items: readonly T[], isSteering: (item: T) => boolean): T[] {
  return [...items.filter(isSteering), ...items.filter(item => !isSteering(item))];
}

export interface PendingSubmission { requestId: string; text?: string; mode: 'queue' | 'steer'; }
export type QueueProjectionItem = (QueueItem | PendingSubmission) & { state: string };

export function projectQueueDock(hostQueue: QueueItem[], pendingSubmissions: Iterable<PendingSubmission>, committedIds: ReadonlySet<string>, removedIds: ReadonlySet<string>): { lastQueuedId?: string; items: QueueProjectionItem[] } {
    const visibleHostQueue = hostQueue.filter((item) => !removedIds.has(item.id)
      && (typeof item.requestId !== 'string' || !committedIds.has(item.requestId)));
    const represented = new Set(visibleHostQueue.map((item) => item.requestId).filter(Boolean));
    return {
      lastQueuedId: visibleHostQueue.filter((item) => item.placement === 'queued' && item.sourceKind === 'user').at(-1)?.id,
      items: steeringFirst([
        ...visibleHostQueue.map((item) => ({ ...item, state: item.sourceKind !== 'user'
          ? `${item.contextLabel ?? 'Context update'} · ${item.placement === 'queued' ? 'Queued' : 'Next step'}`
          : item.placement === 'steering' ? 'Steering' : item.placement === 'context' ? 'Next step' : 'Queued' })),
        ...[...pendingSubmissions].filter((item) => !represented.has(item.requestId)
          && !committedIds.has(item.requestId))
          .map((item) => ({ ...item, state: item.mode === 'steer' ? 'Submitting steering' : 'Submitting' })),
      ], item => 'placement' in item ? isHumanSteering(item) : item.mode === 'steer'),
    };
  }

export function canSteerQueued(item: { placement?: string } | undefined, running: boolean) {
    return running && item?.placement === 'queued';
  }

export function submitModeForGesture(running: boolean, ctrlKey: boolean, draft = '', compacting = false) {
    if (compacting && !running) return 'queue';
    return draft.startsWith('!') || running && ctrlKey ? 'steer' : 'queue';
  }

export function submittedPromptText(draft: string) {
    return (draft.startsWith('!') ? draft.slice(1) : draft).trim();
  }

export function sendActionForGesture(running: boolean, controlHeld: boolean, draft = '', compacting = false) {
    if (compacting && !running) return { mode: 'queue', label: 'Queue',
      title: draft.startsWith('!')
        ? 'Queue after compaction; leading ! is not sent'
        : 'Queue after compaction (Enter or click)' };
    if (draft.startsWith('!')) {
      return { mode: 'steer', label: 'Steer', title: running
        ? 'Steer into the current Turn; leading ! is not sent'
        : 'Send immediately in a new Turn; leading ! is not sent' };
    }
    if (!running) return { mode: 'send', label: 'Send', title: 'Send message (Enter or click)' };
    if (controlHeld) {
      return { mode: 'steer', label: 'Steer', title: 'Steer into the current Turn (Ctrl+Enter or Ctrl+click)' };
    }
    return { mode: 'queue', label: 'Queue', title: 'Queue for the next Turn (Enter or click)' };
  }
