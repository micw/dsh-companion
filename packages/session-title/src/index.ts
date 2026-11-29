/** Remote access to DSH-owned live session title refresh. */
import { Context, Service } from '@deepseek-ai/cordis'
import { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import '@deepseek-ai/dsh-session-title'
import '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-api-session-controller'

declare module '@deepseek-ai/cordis' {
  interface Context {
    companionSessionTitle: CompanionSessionTitle
  }
}

/** Exposes explicit title regeneration without retaining a second title state. */
export class CompanionSessionTitle extends TypertRemoteService {
  static inject = ['sessions', 'sessionTitle', 'sessionProjections']

  constructor(ctx: Context) {
    super(ctx, 'companionSessionTitle')
  }

  private selectionHandle!: ProjectionHandle<ReturnType<typeof modelSelectionProjectionDefinition.init>>

  protected async [Service.init](): Promise<void> {
    // The registry shares the canonical unit and refcounts its owners. Retaining
    // the published definition provides a typed reader without a second fold.
    this.selectionHandle = await this.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  }

  /** Refresh a live session with its durable next-request model selection, without consuming that selection. */
  @Remote('refreshTitle')
  async refreshTitle(sessionId: string, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted()
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.trim() !== sessionId) {
      throw new Error('A nonempty canonical session id is required')
    }
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined) throw new Error(`Session ${JSON.stringify(sessionId)} is not live`)
    const selection = this.selectionHandle.stateOf(session)
    const next = selection.pending ?? selection.lastUsed
    const route = next === null ? undefined : { provider: next.provider, model: next.model }
    const snapshot = await this.ctx.sessionTitle.refresh(session, signal, route)
    return snapshot?.title
  }

  /** Release only a fork-inherited user pin so the branch agent may set its own title. */
  @Remote('prepareForkTitle')
  async prepareForkTitle(sessionId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.trim() !== sessionId) {
      throw new Error('A nonempty canonical session id is required')
    }
    const session = this.ctx.sessions.get(SessionId(sessionId))
    if (session === undefined || !session.header.isSeeded || session.header.origin === 'subagent') {
      throw new Error('A live ordinary fork is required')
    }
    const title = this.ctx.sessionTitle.get(session)
    if (title?.source.kind === 'user' && !session.isOwnSeq(title.eventSeq)) {
      await this.ctx.sessionTitle.refresh(session, signal)
    }
  }
}

export default CompanionSessionTitle
