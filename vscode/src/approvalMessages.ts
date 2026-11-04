/** Validated one-shot approval answers from the chat Webview. */

export interface ApproveWithFullAccessMessage {
  readonly type: 'approveWithFullAccess';
  readonly requestId: string;
  readonly token: string;
}

export function isApproveWithFullAccessMessage(value: unknown): value is ApproveWithFullAccessMessage {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 3
    && Reflect.get(value, 'type') === 'approveWithFullAccess'
    && typeof Reflect.get(value, 'requestId') === 'string' && uuid.test(Reflect.get(value, 'requestId'))
    && typeof Reflect.get(value, 'token') === 'string' && uuid.test(Reflect.get(value, 'token'));
}

export interface AnswerApprovalMessage {
  readonly type: 'answerApproval';
  readonly token: string;
  readonly outcome: 'allowed-once' | 'rejected';
}

/** Accept only one answer for a process-local pending approval token. */
export function isAnswerApprovalMessage(value: unknown): value is AnswerApprovalMessage {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === 3
    && Reflect.get(value, 'type') === 'answerApproval'
    && typeof Reflect.get(value, 'token') === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(Reflect.get(value, 'token'))
    && (Reflect.get(value, 'outcome') === 'allowed-once' || Reflect.get(value, 'outcome') === 'rejected');
}
