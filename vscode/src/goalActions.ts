import type { DshClient, DshGoalActivity, DshGoalUpdateRequest } from './dshClient';

export type GoalActionMessage = DshGoalUpdateRequest & {
  readonly type: 'goalAction';
  readonly requestId: string;
};

/** A panel supplies an exact goal reference, never a Session id or an RPC name. */
export function isGoalActionMessage(value: unknown): value is GoalActionMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, requestId, id, revision, action, objective } = value as Record<string, unknown>;
  if (type !== 'goalAction' || typeof requestId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestId)
    || typeof id !== 'string' || !id.trim() || id.length > 256
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || !Object.keys(value).every(key => ['type', 'requestId', 'id', 'revision', 'action', 'objective'].includes(key))) return false;
  if (action === 'edit') return typeof objective === 'string' && objective.length <= 65536 && !!objective.trim();
  return !Object.hasOwn(value, 'objective') && (action === 'clear' || action === 'resume' || action === 'pause');
}

/** Recheck the panel, owner and revision after asynchronous user confirmation. */
export async function applyGoalAction(
  message: GoalActionMessage,
  client: Pick<DshClient, 'updateGoal'>,
  current: () => DshGoalActivity | null | undefined,
  confirmClear: () => Promise<boolean>,
): Promise<'success' | 'cancelled'> {
  const { id, revision, action, objective } = message;
  function check() {
    const goal = current();
    if (!goal || goal.id !== id || goal.revision !== revision || goal.phase === 'complete') {
      throw new Error('Goal changed. Review its current state before trying again.');
    }
  }
  check();
  if (action === 'clear') {
    if (!await confirmClear()) return 'cancelled';
    check();
  }
  await client.updateGoal({ id, revision, action, ...(objective === undefined ? {} : { objective }) });
  return 'success';
}
