import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { HandoverBridge } from './bridge.js'
import type { Checkpoint } from './bridge.js'
import type { HandoverRequest, HandoverResult } from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Context { companionHandover: CompanionHandover }
}

// Structural adapter until the pinned core and controller publish these APIs.
type StartupResume = (owner: Context, options: { resumeSessionId: string }, checkpoint: Checkpoint) => Promise<{ agent: unknown }>
interface PlannedLoop {
  beginPlannedInterruption(): { checkpoints: Promise<readonly Checkpoint[]>; release(): void }
  claimStartupRecovery(): { commit(run: (resume: StartupResume) => Promise<void>): Promise<void> }
}
interface PlannedSessionController {
  recoverPlannedSession(sessionId: string, resume: (options: { resumeSessionId: string }) => Promise<unknown>): Promise<unknown>
}

/** Owner-only managed lifecycle RPCs, unavailable without trusted managed launch configuration. */
export class CompanionHandover extends TypertRemoteService {
  static inject = ['agentLoop', 'sessionController', 'remoteAccess']
  private readonly bridge: HandoverBridge | undefined

  constructor(ctx: Context) {
    super(ctx, 'companionHandover')
    const { DSH_COMPANION_HANDOVER_ROOT: root, DSH_COMPANION_DEPLOYMENT_ID: deploymentId,
      DSH_COMPANION_DEPLOYMENT_DIRECTORY: directory, DSH_COMPANION_ACTIVE_RECORD: activeRecord,
      DSH_COMPANION_HANDOVER_TRANSACTION_ID: startupTransactionId } = process.env
    const loop = Reflect.get(ctx, 'agentLoop') as PlannedLoop | undefined
    const controller = Reflect.get(ctx, 'sessionController') as PlannedSessionController | undefined
    if (root && deploymentId && directory && activeRecord && typeof loop?.beginPlannedInterruption === 'function'
      && typeof loop.claimStartupRecovery === 'function' && typeof controller?.recoverPlannedSession === 'function') {
      const startup = startupTransactionId === undefined ? undefined : loop.claimStartupRecovery()
      this.bridge = new HandoverBridge({ root, deploymentId, directory, activeRecord,
        ...(startupTransactionId === undefined ? {} : { startupTransactionId }) }, {
        begin: () => loop.beginPlannedInterruption(),
        ...(startup === undefined ? {} : { commit: run => startup.commit(resume => run(async checkpoint => {
          await controller.recoverPlannedSession(checkpoint.sessionId, async options => {
            if (options.resumeSessionId !== checkpoint.sessionId) throw new Error('Invalid planned resume session')
            return (await resume(ctx, options, checkpoint)).agent
          })
        })) }),
      })
    }
  }

  private async run(op: 'prepare' | 'status' | 'abort' | 'commit', request: HandoverRequest, signal: AbortSignal): Promise<HandoverResult> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner' || !this.ctx.remoteAccess.allows({ kind: 'global' }) || !this.bridge) {
      throw new Error('Managed runtime handover is not available to this caller or deployment')
    }
    signal.throwIfAborted()
    // Caller disconnect does not undo an admitted durable mutation.
    try { return await this.bridge.run(op, request) } catch {
      throw new Error('Managed runtime handover was refused; inspect transaction status before taking further action')
    }
  }

  @Remote('prepare')
  async prepare(request: HandoverRequest, signal: AbortSignal): Promise<HandoverResult> { return this.run('prepare', request, signal) }

  @Remote('status')
  async status(request: HandoverRequest, signal: AbortSignal): Promise<HandoverResult> { return this.run('status', request, signal) }

  @Remote('abort')
  async abort(request: HandoverRequest, signal: AbortSignal): Promise<HandoverResult> { return this.run('abort', request, signal) }

  @Remote('commit')
  async commit(request: HandoverRequest, signal: AbortSignal): Promise<HandoverResult> { return this.run('commit', request, signal) }
}

export default CompanionHandover
