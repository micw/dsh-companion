import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import { apply as registerUpstream } from '@deepseek-ai/dsh-tool-session-control'
import type { PreToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-companion-session-control'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'sessionQuery', 'approval']

export interface Config {
  crossWorkspaceGrants?: { from: string; to: string }[]
}

export const Config: z<Config> = z.object({
  crossWorkspaceGrants: z.array(z.object({ from: z.string().required(), to: z.string().required() })).default([]),
})

const TOOL = 'session_send_message'
const DENIED = 'Session messaging is unavailable for this request.'
const deny = { kind: 'deny', reason: DENIED } as const

function root(path: unknown): path is string {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
}

// RC4 records the canonical workspace at creation; the mutable working directory
// and the parent id of a historical ordinary fork are not authority signals.
function ordinary(header: SessionHeader): header is SessionHeader & { cwd: string } {
  return root(header.cwd) && (header.origin === undefined || header.origin === 'rewind')
    && (header.delegationDepth === undefined || header.delegationDepth === 0)
}

interface Permit {
  agent: Agent
  sender: SessionId
  target: SessionId
  from: string
  to: string
  args: unknown
}

export function apply(ctx: Context, config: Config = {}): void {
  const grants = config.crossWorkspaceGrants ?? []
  if (!Array.isArray(grants) || grants.length > 64 || grants.some(g => !root(g?.from) || !root(g?.to) || g.from === g.to)) {
    throw new TypeError('Expected up to 64 directional grants between distinct absolute workspace roots.')
  }
  const routes = grants.map(({ from, to }) => ({ from, to }))
  const pending = new WeakMap<ToolExecution, Permit>()
  const guarded = new WeakMap<ToolExecution, Permit>()
  let active = true
  ctx.effect(() => () => { active = false }, 'sessionControl.revoke')

  function current(exec: ToolExecution, permit: Permit): boolean {
    const { agent, sender, target, from } = permit
    const { header } = agent.session
    const archived = ctx.workspaceRegistry.archivedSessionIds
    return active && !exec.signal.aborted && exec.agent === agent && exec.arguments === permit.args
      && agent.id === sender && agent.session.id === sender && header.id === sender
      && ordinary(header) && header.cwd === from && !archived.includes(sender) && !archived.includes(target)
  }

  async function lookup(target: SessionId, signal: AbortSignal): Promise<string | undefined> {
    const rows = await ctx.sessionQuery.filterSessions([{ kind: 'id', values: [target] }], signal)
    const row = rows[0]
    if (rows.length !== 1 || !row || row.header.id !== target || !ordinary(row.header)
      || (!row.live && !row.persisted) || row.formatStatus === 'migration-required') return
    return row.header.cwd
  }

  // RC4 exports a plugin, not a delivery function. Collect its definition in an
  // isolated Cordis scope: the unrestricted tool never enters the public registry.
  const isolated = ctx.isolate('tools').isolate('sessionController')
  const definitions: ToolDefinition[] = []
  isolated.provide('tools', { register(tool: ToolDefinition) { definitions.push(tool) } })
  // Preserve the controller's shared restore and upstream cancellation behavior,
  // but check the actual resumed identity before upstream gets a chance to steer.
  const delivery = new AsyncLocalStorage<{ exec: ToolExecution; permit: Permit }>()
  isolated.provide('sessionController', {
    async resolveAgent(id: SessionId) {
      const call = delivery.getStore()
      if (!call || call.permit.target !== id || !current(call.exec, call.permit)) throw new Error(DENIED)
      const found = await ctx.sessionController.resolveAgent(id)
      if ('error' in found) return found
      const { header } = found.agent.session
      if (!current(call.exec, call.permit) || found.agent.id !== id || found.agent.session.id !== id
        || header.id !== id || !ordinary(header) || header.cwd !== call.permit.to) throw new Error(DENIED)
      return found
    },
  })
  registerUpstream(isolated)
  const upstream = definitions[0]
  if (definitions.length !== 1 || upstream?.name !== TOOL) throw new Error('Unsupported DSH session control registration.')

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (exec.name !== TOOL) return next()
    const { agent, arguments: args } = exec
    if (!active || !agent || exec.signal.aborted || !ordinary(agent.session.header)
      || !args || typeof args !== 'object' || !('session_id' in args) || typeof args.session_id !== 'string'
      || !args.session_id.trim() || !('message' in args) || typeof args.message !== 'string' || !args.message.trim()) return deny
    const sender = agent.id
    const target = brandString<SessionId>(args.session_id)
    const from = agent.session.header.cwd
    if (sender === target || sender !== agent.session.id || sender !== agent.session.header.id) return deny
    try {
      const to = await lookup(target, exec.signal)
      if (!to || (from !== to && !routes.some(route => route.from === from && route.to === to))) return deny
      const permit = { agent, sender, target, from, to, args }
      if (!current(exec, permit)) return deny
      const decision = await next()
      if (decision.kind === 'deny' || decision.kind === 'cancel') return decision
      // An outer waterfall listener can replace an 'ask' with 'allow'. Require
      // the DSH service's explicit, audited answer before minting the permit.
      if (from !== to) {
        if (!current(exec, permit)) return deny
        const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(120_000)])
        const outcome = await ctx.approval.request({
          agent, callId: exec.callId, toolName: TOOL, signal,
          reason: 'Send this message to a session in another workspace? This can start a turn there.',
        })
        if (signal.aborted || outcome !== 'allowed-once') return deny
      }
      if (!current(exec, permit)) return deny
      pending.set(exec, permit)
      return decision
    } catch {
      return deny
    }
  }, { prepend: true })

  ctx.tools.guard(exec => {
    if (exec.name !== TOOL) return
    const permit = pending.get(exec)
    pending.delete(exec)
    if (!permit || !current(exec, permit)) return DENIED
    guarded.set(exec, permit)
  })

  ctx.tools.register({
    ...upstream,
    async execute(args, exec) {
      const permit = guarded.get(exec)
      guarded.delete(exec)
      try {
        if (!permit || args !== permit.args || !current(exec, permit)
          || await lookup(permit.target, exec.signal) !== permit.to || !current(exec, permit)) throw new Error(DENIED)
        return await delivery.run({ exec, permit }, () => upstream.execute(args, exec))
      } catch {
        exec.signal.throwIfAborted()
        // Controller failures can contain private paths or persistence details.
        throw new Error(DENIED)
      }
    },
  })
}
