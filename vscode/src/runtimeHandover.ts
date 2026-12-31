import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const REQUEST_TIMEOUT_MS = 5_000;
// Prepare can wait for work to settle. A client timeout does not cancel or confirm it.
const PREPARE_TIMEOUT_MS = 65_000;
const states = ['absent', 'preparing', 'prepared', 'aborted', 'committing', 'committed', 'failed'] as const;
type HandoverState = typeof states[number];
type Operation = 'prepare' | 'status' | 'abort' | 'commit';

interface RuntimeBootstrap {
  readonly origin: string;
  bootstrapUrl(): Promise<string>;
}

export interface HandoverIntent {
  readonly transactionId: string;
  readonly sourceDeploymentId: string;
  readonly targetDeploymentId: string;
  readonly targetDirectory: string;
}

export interface HandoverStatus {
  readonly transactionId: string;
  readonly sourceDeploymentId: string;
  readonly targetDeploymentId: string;
  readonly state: HandoverState;
  readonly checkpointCount: number;
}

export type HandoverProbe =
  | { readonly capability: 'supported'; readonly status: HandoverStatus }
  | { readonly capability: 'unavailable' };

/** Transport failure or unexpected acknowledgement. Never implies a mutation did not run. */
export class HandoverUnconfirmed extends Error {
  constructor(readonly operation: Operation) {
    super(`DSH planned handover ${operation} was not confirmed`);
    this.name = 'HandoverUnconfirmed';
  }
}

/** Installer-only handshake. The caller owns the manager lock and all lifecycle decisions. */
export function createRuntimeHandover(intent: HandoverIntent) {
  const args: HandoverIntent = {
    transactionId: intent.transactionId,
    sourceDeploymentId: intent.sourceDeploymentId,
    targetDeploymentId: intent.targetDeploymentId,
    targetDirectory: intent.targetDirectory,
  };
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(args.transactionId)
    || !args.sourceDeploymentId || !args.targetDeploymentId || args.sourceDeploymentId === args.targetDeploymentId
    || !isAbsolute(args.targetDirectory)) {
    throw new Error('Invalid DSH planned handover intent');
  }

  async function request(runtime: RuntimeBootstrap, operation: Operation): Promise<HandoverStatus | undefined> {
    try {
      const origin = new URL(runtime.origin);
      if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.origin !== runtime.origin) {
        throw new Error();
      }
      const launch = new URL(await runtime.bootstrapUrl());
      if (launch.origin !== origin.origin || launch.pathname !== '/' || launch.username || launch.password
        || launch.hash || launch.searchParams.getAll('token').length !== 1 || !launch.searchParams.get('token')) {
        throw new Error();
      }
      const exchange = await fetch(launch, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0];
      if (exchange.status !== 303 || cookie === undefined || !/^[^=;,\s]+=[^;,\s]+$/u.test(cookie)) {
        throw new Error();
      }

      const method = `companionHandover/${operation}`;
      const rpcId = randomUUID();
      const response = await fetch(new URL(`/api/${method}`, origin), {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.timeout(operation === 'prepare' ? PREPARE_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', cookie, origin: origin.origin },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { request: args } } }),
      });
      if (!response.ok) throw new Error();
      const envelope: unknown = await response.json();
      if (!isRecord(envelope) || envelope.type !== 'server-response' || envelope.rpcId !== rpcId
        || !isRecord(envelope.result)) throw new Error();
      const result = envelope.result;
      if (operation === 'status' && result.ok === false && isRecord(result.error)
        && result.error.code === 'gateway/invocation-unavailable'
        && result.error.message === `typert gateway: ${method}: no active Remote method exports this endpoint`
        && isRecord(result.error.details) && result.error.details.endpoint === method) return undefined;

      const value = result.value;
      if (result.ok !== true || !isRecord(value) || value.transactionId !== args.transactionId
        || value.sourceDeploymentId !== args.sourceDeploymentId || value.targetDeploymentId !== args.targetDeploymentId
        || !isState(value.state) || typeof value.checkpointCount !== 'number'
        || !Number.isSafeInteger(value.checkpointCount) || value.checkpointCount < 0) throw new Error();
      return {
        transactionId: args.transactionId, sourceDeploymentId: args.sourceDeploymentId,
        targetDeploymentId: args.targetDeploymentId, state: value.state, checkpointCount: value.checkpointCount,
      };
    } catch {
      // URLs, cookies, response diagnostics and transport causes can contain credentials.
      throw new HandoverUnconfirmed(operation);
    }
  }

  async function expectState(runtime: RuntimeBootstrap, operation: Operation, state: HandoverState): Promise<HandoverStatus> {
    const result = await request(runtime, operation);
    if (result?.state !== state) throw new HandoverUnconfirmed(operation);
    return result;
  }

  return {
    prepare: (source: RuntimeBootstrap) => expectState(source, 'prepare', 'prepared'),
    async status(runtime: RuntimeBootstrap): Promise<HandoverProbe> {
      const status = await request(runtime, 'status');
      return status === undefined ? { capability: 'unavailable' } : { capability: 'supported', status };
    },
    abort: (source: RuntimeBootstrap) => expectState(source, 'abort', 'aborted'),
    /** Call on the candidate under the manager lock, after atomically publishing its active record. */
    async commitAfterPublication(candidate: RuntimeBootstrap, activeRecord: string): Promise<HandoverStatus> {
      try {
        const record: unknown = JSON.parse(await readFile(activeRecord, 'utf8'));
        if (!isRecord(record) || record.formatVersion !== 1 || record.directory !== args.targetDirectory) throw new Error();
      } catch {
        throw new Error('Cannot commit DSH planned handover without the published candidate active record');
      }
      return expectState(candidate, 'commit', 'committed');
    },
  };
}

function isState(value: unknown): value is HandoverState {
  return states.some(state => state === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
