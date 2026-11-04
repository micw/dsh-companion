import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { decodeRemoteCommand, decodeRemoteSnapshot } from './protocol.js'
import type { RemoteCommand, RemoteSnapshot } from './protocol.js'

export interface AccessConfig { revision: number; enabled: boolean; gatewayUrl: string; displayName: string; runtimeId: string }
export interface ManagerDependencies {
  config(): AccessConfig
  describe(): Promise<{ configured: boolean; writable: boolean }>
  resolve(): Promise<string | undefined>
  set(value: string): Promise<void>
  unset(): Promise<void>
  edit(value: AccessConfig, expectedRevision: number): Promise<void>
  restart(): void
}
/** Safe attention signal: no backend exception or credential material is retained. */
export class CredentialRestoreFailure extends Error {
  constructor() { super('Remote access credential could not be restored. Check the saved token before retrying.') }
}
/** Serial, keyless-testable management seam. Credentials never enter snapshots. */
export class AccessManager {
  state: RemoteSnapshot['state'] = 'disabled'
  mutating = false
  private restorationFailed = false
  private queue: Promise<void> = Promise.resolve()
  constructor(private readonly deps: ManagerDependencies) {}
  manage(input: RemoteCommand, signal: AbortSignal): Promise<RemoteSnapshot> {
    const command = decodeRemoteCommand(input)
    const result = this.queue.then(async () => {
      signal.throwIfAborted()
      if (command.kind !== 'load') {
        this.mutating = true
        try { await this.mutate(command, signal) } finally { this.mutating = false }
      }
      const config = this.deps.config()
      const credential = await this.deps.describe()
      return decodeRemoteSnapshot({ ...config, displayName: config.displayName || hostname().slice(0, 120), tokenConfigured: credential.configured,
        tokenWritable: credential.writable, state: this.restorationFailed ? 'error' : config.enabled ? this.state : 'disabled' })
    })
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }
  private async mutate(command: Exclude<RemoteCommand, { kind: 'load' }>, signal: AbortSignal): Promise<void> {
    const previous = this.deps.config()
    if (command.revision !== previous.revision) throw new Error('Remote access settings changed; refresh before saving')
    if (this.restorationFailed && command.kind === 'save' && command.token === undefined) throw new CredentialRestoreFailure()
    let oldToken: string | undefined
    let tokenWritten = false
    try {
      if (command.kind === 'save' && command.token !== undefined) {
        if (!(await this.deps.describe()).writable) throw new Error('Remote access credential is not writable')
        oldToken = await this.deps.resolve()
        await this.deps.set(command.token)
        tokenWritten = true
      }
      signal.throwIfAborted()
      const next: AccessConfig = command.kind === 'disconnect' ? { ...previous, enabled: false, revision: previous.revision + 1 }
        : { revision: previous.revision + 1, enabled: command.enabled, gatewayUrl: command.gatewayUrl,
          displayName: command.displayName, runtimeId: previous.runtimeId || randomUUID() }
      if (next.enabled && (!next.gatewayUrl || !(await this.deps.describe()).configured)) throw new Error('Remote access requires a gateway and credential')
      await this.deps.edit(next, command.revision)
    } catch {
      if (tokenWritten) {
        try { if (oldToken === undefined) await this.deps.unset(); else await this.deps.set(oldToken) }
        catch { this.restorationFailed = true; this.state = 'error'; throw new CredentialRestoreFailure() }
      }
      throw new Error('Remote access settings could not be saved; refresh and retry')
    }
    if (command.kind === 'save' && command.token !== undefined) this.restorationFailed = false
    this.deps.restart()
  }
}
