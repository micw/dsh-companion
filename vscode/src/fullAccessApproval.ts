import type { ApproveWithFullAccessMessage } from './approvalMessages';

export type FullAccessApprovalStatus = 'accepted' | 'cancelled' | 'unavailable' | 'permission-failed'
  | 'permission-changed-approval-unavailable' | 'permission-state-unknown';

export interface FullAccessApprovalResult {
  readonly type: 'fullAccessApprovalResult';
  readonly requestId: string;
  readonly token: string;
  readonly status: FullAccessApprovalStatus;
}

export interface FullAccessApprovalClient {
  readonly sessionId: string | undefined;
  canAnswerApproval(token: string): boolean;
  canSelectPermission(preset: string): boolean;
  selectPermission(preset: string): Promise<void>;
  answerApproval(token: string, outcome: 'allowed-once'): boolean;
}

/** One handler per panel binding; spent tokens cannot trigger another permission mutation. */
export function createFullAccessApprovalHandler(dependencies: {
  client: Promise<FullAccessApprovalClient>;
  confirm: () => Promise<boolean>;
  isCurrent: (client: FullAccessApprovalClient) => boolean;
}): (message: ApproveWithFullAccessMessage) => Promise<FullAccessApprovalResult> {
  const tokens = new Set<string>();
  const requests = new Set<string>();
  return async message => {
    const result = (status: FullAccessApprovalStatus): FullAccessApprovalResult => ({
      type: 'fullAccessApprovalResult', requestId: message.requestId, token: message.token, status,
    });
    if (tokens.has(message.token) || requests.has(message.requestId)) return result('unavailable');
    tokens.add(message.token);
    requests.add(message.requestId);
    try {
      const client = await dependencies.client;
      const sessionId = client.sessionId;
      const current = () => sessionId !== undefined && client.sessionId === sessionId && dependencies.isCurrent(client);
      if (!current() || !client.canAnswerApproval(message.token)
        || !client.canSelectPermission('danger-full-access')) return result('unavailable');
      if (!await dependencies.confirm()) {
        tokens.delete(message.token);
        return result('cancelled');
      }
      if (!current() || !client.canAnswerApproval(message.token)) return result('unavailable');
      if (!client.canSelectPermission('danger-full-access')) return result('permission-failed');
      try {
        await client.selectPermission('danger-full-access');
      } catch {
        // A transport failure can occur after DSH applied the command. Never retry or approve.
        return result('permission-state-unknown');
      }
      if (!current() || !client.canAnswerApproval(message.token)) return result('permission-changed-approval-unavailable');
      return result(client.answerApproval(message.token, 'allowed-once')
        ? 'accepted' : 'permission-changed-approval-unavailable');
    } catch {
      return result('unavailable');
    }
  };
}
