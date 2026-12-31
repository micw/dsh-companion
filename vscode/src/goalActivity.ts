import type { CanonicalClientGraph } from './dshClient';

export interface DshGoalActivity {
  readonly id: string;
  readonly revision: number;
  readonly objective: string;
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete';
  readonly roundsStarted: number;
  readonly maxGoalRounds: number;
  readonly activation: 'armed' | 'disarmed' | 'unknown';
  readonly blockedReason?: { readonly code: string; readonly message: string };
}

export interface DshGoalUpdateRequest {
  readonly id: string;
  readonly revision: number;
  readonly action: 'resume' | 'pause' | 'clear' | 'edit';
  readonly objective?: string;
}

type Session = ReturnType<CanonicalClientGraph['sessions']['retain']>['binding']['session'];
type Ref = Pick<DshGoalActivity, 'id' | 'revision'>;
type Activation = Pick<DshGoalActivity, 'id' | 'revision' | 'activation'>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validRef(value: unknown): value is Ref & Record<string, unknown> {
  return record(value) && typeof value.id === 'string' && value.id.trim() !== '' && value.id.length <= 256
    && positive(value.revision);
}

function matches(left: Ref | null | undefined, right: Ref): boolean {
  return left?.id === right.id && left.revision === right.revision;
}

function activation(value: unknown): Activation | undefined {
  if (!validRef(value) || (value.activation !== 'armed' && value.activation !== 'disarmed')) return;
  return { id: value.id, revision: value.revision, activation: value.activation };
}

function snapshot(goal: unknown, rounds: unknown): DshGoalActivity | null {
  if (!validRef(goal) || typeof goal.objective !== 'string' || !goal.objective.trim()
    || !positive(goal.maxGoalRounds) || (rounds !== 0 && !positive(rounds))) return null;
  const { id, revision, objective, phase, maxGoalRounds, blockedReason } = goal;
  if (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete') return null;
  const result: DshGoalActivity = { id, revision, objective, phase, maxGoalRounds, roundsStarted: rounds, activation: 'unknown' };
  if (phase !== 'blocked') return blockedReason === undefined ? result : null;
  if (!record(blockedReason) || typeof blockedReason.code !== 'string' || !blockedReason.code.trim()
    || typeof blockedReason.message !== 'string' || !blockedReason.message.trim()) return null;
  return { ...result, blockedReason: { code: blockedReason.code, message: blockedReason.message } };
}

function projectionOf(session: Session) {
  try { return session.projections.faceOf('goal'); }
  catch { return undefined; } // Older clients may not register this projection.
}

function projected(value: unknown): DshGoalActivity | null {
  return record(value) ? snapshot(value.goal, value.roundsStarted) : null;
}

export function goalUpdateArgs(session: Session, request: DshGoalUpdateRequest): unknown[] {
  if (!validRef(request) || !['resume', 'pause', 'clear', 'edit'].includes(request.action)
    || (request.action === 'edit' ? typeof request.objective !== 'string' || !request.objective.trim()
      || request.objective.length > 65536 : request.objective !== undefined)) {
    throw new Error('Invalid goal update');
  }
  if (!matches(projected(projectionOf(session)?.getSnapshot()), request)) {
    throw new Error('The goal changed. Check the current goal before retrying.');
  }
  const ref = { id: request.id, revision: request.revision };
  return request.action === 'edit' ? [ref, { objective: request.objective!.trim() }] : [ref];
}

/** Clear returns a tombstone; the other verbs return a GoalView. Neither replaces the projection. */
export function validateGoalUpdate(request: DshGoalUpdateRequest, value: unknown): void {
  if (validRef(value) && value.id === request.id && value.revision === request.revision + 1) {
    if (request.action === 'clear') return;
    const live = activation(value);
    const view = snapshot(value, value.roundsStarted);
    if (live && view && (request.action === 'edit' ? view.objective === request.objective?.trim()
      : request.action === 'pause' ? view.phase === 'paused' && live.activation === 'disarmed'
        : view.phase === 'active' && live.activation === 'armed')) return;
  }
  throw new Error('DSH returned an invalid goal update. Check /goal before retrying.');
}

/** Durable fields always come from the retained Session. Only exact-ref live activation is overlaid. */
export function watchGoalActivity(graph: CanonicalClientGraph, session: Session, get: () => Promise<unknown>,
  publish: (goal: DshGoalActivity | null) => void): { reset(): void; dispose(): void } {
  const projection = projectionOf(session);
  const connection = graph.connection.state;
  let current: DshGoalActivity | null = null;
  let pending: Activation | undefined;
  let ready = false;
  let running = false;
  let generation = 0;
  const disposers: (() => void)[] = [];

  function overlay(next: DshGoalActivity['activation']): void {
    if (current?.phase !== 'active') return;
    if (current.activation === next) return;
    current = { ...current, activation: next };
    publish(current);
  }

  function refresh(): void {
    const read = ++generation;
    if (!ready || current?.phase !== 'active') return;
    const ref = current;
    void get().then(result => {
      if (read !== generation || !record(result) || result.ok !== true) return;
      const next = activation(result.value);
      if (!next || !matches(next, ref)) return;
      overlay(next.activation);
    }, () => { /* An unavailable live read says nothing about durable phase or activation. */ });
  }

  function project(force = false): void {
    const goal = projected(projection?.getSnapshot());
    if (goal && current?.id === goal.id && (goal.revision < current.revision || goal.roundsStarted < current.roundsStarted)) {
      if (force) publish(current);
      return;
    }
    if (!force && (goal ? matches(current, goal) && current?.roundsStarted === goal.roundsStarted : !current)) return;
    if (goal?.phase === 'active') {
      if (pending && matches(pending, goal)) {
        current = { ...goal, activation: pending.activation };
        pending = undefined;
      } else if (current && matches(current, goal)) current = { ...goal, activation: current.activation };
      else current = goal;
    } else current = goal;
    publish(current);
    refresh();
  }

  function syncSession(): void {
    const state = session.getSnapshot();
    const nextReady = connection.getSnapshot() === 'connected' && record(state) && state.openState === 'open';
    const nextRunning = record(state) && state.running === true;
    if (ready === nextReady && running === nextRunning) return;
    ready = nextReady;
    running = nextRunning;
    if (!ready) {
      pending = undefined;
      overlay('unknown');
    }
    refresh();
  }

  if (projection) {
    disposers.push(projection.subscribe(() => project()), session.subscribe(syncSession), connection.subscribe(syncSession));
    const off = graph.remote?.$on?.('goal/activation-changed', event => {
      if (!ready || !record(event) || event.sessionId !== session.sessionId) return;
      const next = activation(event.goal);
      if (event.goal !== undefined && !next) return;
      if (next && !matches(current, next)) {
        // Activation can arrive before the corresponding projection notification.
        if (next.id !== current?.id || next.revision > current.revision) pending = next;
        return;
      }
      generation++;
      if (!next) pending = undefined;
      overlay(next?.activation ?? 'unknown');
    });
    if (off) disposers.push(off);
    syncSession();
  }
  project(true);
  return {
    reset: () => project(true),
    dispose() {
      ready = false;
      generation++;
      for (const dispose of disposers) dispose();
    },
  };
}
