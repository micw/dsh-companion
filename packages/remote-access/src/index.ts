import { hostname } from 'node:os'
import { isAbsolute } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'
import type { WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { connectorConfig, createAdapter, exchangeLaunchUrl, startConnector } from '@dsh-companion/runtime-connector/library'
import { AccessManager, CredentialRestoreFailure } from './manager.js'
import type { AccessConfig } from './manager.js'
import { TOKEN_REFERENCE } from './protocol.js'
import type { RemoteCommand, RemoteSnapshot } from './protocol.js'

export interface Config { gatewayUrl: Volatile<string>; displayName: Volatile<string>; runtimeId: Volatile<string>; enabled: Volatile<boolean>; revision: Volatile<number> }
const schema = z.object({ gatewayUrl: z.string().default('').volatile(), displayName: z.string().default('').volatile(),
  runtimeId: z.string().default('').volatile(), enabled: z.boolean().default(false).volatile(), revision: z.number().step(1).min(0).default(0).volatile() })
declare module '@deepseek-ai/cordis' { interface Context { companionRemoteAccess: CompanionRemoteAccess } }

export class CompanionRemoteAccess extends TypertRemoteService {
  static inject = ['credentials', 'configEditor', 'webServer']
  static Config = schema
  declare readonly ctx: Context
  private manager!: AccessManager
  private generation = 0
  private disposed = false
  private cancellation: AbortController | undefined
  private connector: ReturnType<typeof startConnector> | undefined
  private restartQueue: Promise<void> = Promise.resolve()
  constructor(private readonly ownerContext: Context, readonly config: Config) { super(ownerContext, 'companionRemoteAccess') }
  protected async [Service.init](): Promise<void> {
    const ref = credentialRef(TOKEN_REFERENCE)
    this.manager = new AccessManager({ config: () => this.current(), describe: () => this.ctx.credentials.describe(ref),
      resolve: async () => (await this.ctx.credentials.resolve(ref))?.value,
      set: value => this.ctx.credentials.set(ref, value), unset: () => this.ctx.credentials.unset(ref),
      edit: async (value, revision) => {
        const entry = this.ownerContext.fiber.entry
        if (!entry) throw new Error('Remote access configuration is unavailable')
        await this.ownerContext.configEditor.edit(entry, current => {
          if ((current.revision ?? 0) !== revision) throw new Error('Remote access settings changed')
          return { ...current, ...value }
        })
      }, restart: () => this.restart() })
    let observedConfig = JSON.stringify(this.current())
    this.ctx.on('loader/volatile-update', () => {
      const next = JSON.stringify(this.current())
      if (next === observedConfig) return
      observedConfig = next
      if (!this.manager.mutating) this.restart()
    })
    this.ctx.on('credentials/reference-updated', updated => { if (updated === TOKEN_REFERENCE && !this.manager.mutating) this.restart() })
    this.ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, this.ctx.fiber)) })
    this.ctx.effect(() => async () => {
      this.disposed = true; ++this.generation; this.cancellation?.abort()
      await this.restartQueue; await this.connector?.stop(); this.connector = undefined
    })
    this.restart()
  }
  @Remote('manage')
  async manage(input: RemoteCommand, signal: AbortSignal): Promise<RemoteSnapshot> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('Remote access requires an owner')
    try { return await this.manager.manage(input, signal) }
    catch (error) {
      if (error instanceof CredentialRestoreFailure) throw new CredentialRestoreFailure()
      throw new Error('Remote access operation failed; refresh settings and retry')
    }
  }
  private current(): AccessConfig { return { gatewayUrl: this.config.gatewayUrl.get(), displayName: this.config.displayName.get(),
    runtimeId: this.config.runtimeId.get(), enabled: this.config.enabled.get(), revision: this.config.revision.get() } }
  private restart(): void {
    if (this.disposed) return
    const generation = ++this.generation
    this.cancellation?.abort()
    this.restartQueue = this.restartQueue.then(async () => {
      await this.connector?.stop(); this.connector = undefined
      if (this.disposed || generation !== this.generation) return
      const controller = new AbortController(); this.cancellation = controller
      void this.connect(generation, controller.signal).catch(() => { if (generation === this.generation && !this.disposed) this.manager.state = 'error' })
    }).catch(() => { this.manager.state = 'error' })
  }
  private launchUrl(origin: URL): string {
    const server = this.ctx.webServer
    if (server.getOrigin() !== origin.origin) throw new Error('Local runtime origin mismatch')
    const entries: WebEntryUrl[] = []
    this.ctx.emit(server, 'webserver/entry-url', origin.href, entries)
    const candidates = entries.map(entry => URL.parse(entry.url)).filter(url =>
      url?.origin === origin.origin && url.pathname === '/' && !url.username && !url.password && !url.hash
      && url.searchParams.size === 1 && url.searchParams.get('token')?.trim())
    const [launch] = candidates
    if (!launch || candidates.length !== 1) throw new Error('Local bootstrap unavailable')
    return launch.href
  }
  private async bootstrap(launchUrl: string, origin: string, signal: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const request = new AbortController()
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted) }
      const aborted = () => { request.abort(); finish(); reject(new Error('Local bootstrap cancelled')) }
      const timer = setTimeout(() => { request.abort(); finish(); reject(new Error('Local bootstrap unavailable')) }, 10_000)
      timer.unref()
      signal.addEventListener('abort', aborted, { once: true })
      if (signal.aborted) { aborted(); return }
      void exchangeLaunchUrl(launchUrl, origin, request.signal).then(cookie => { finish(); resolve(cookie) }, () => { finish(); reject(new Error('Local bootstrap unavailable')) })
    })
  }
  private async connect(generation: number, signal: AbortSignal): Promise<void> {
    const config = this.current()
    if (!config.enabled) { this.manager.state = 'disabled'; return }
    const originValue = process.env.DSH_COMPANION_RUNTIME_ORIGIN
    const clientModule = process.env.DSH_COMPANION_CLIENT_MODULE
    if (!originValue || !clientModule) { this.manager.state = 'waiting-runtime'; return }
    const origin = new URL(originValue)
    if (!origin.port || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/' || !isAbsolute(clientModule)) throw new Error('Invalid local runtime configuration')
    for (let attempt = 0; !signal.aborted && generation === this.generation; attempt++) {
      this.manager.state = attempt === 0 ? 'waiting-runtime' : 'retrying'
      try {
        const token = (await this.ctx.credentials.resolve(credentialRef(TOKEN_REFERENCE)))?.value
        if (!token) { this.manager.state = 'error'; return }
        if (signal.aborted || generation !== this.generation) return
        const launchUrl = this.launchUrl(origin)
        const cookie = await this.bootstrap(launchUrl, origin.origin, signal)
        if (signal.aborted || generation !== this.generation) return
        this.connector = startConnector(connectorConfig({ ...config, token, name: config.displayName || hostname().slice(0, 120) }),
          async emit => createAdapter({ origin: origin.origin, cookie, clientModule, emit }),
          state => { if (generation === this.generation && !signal.aborted) this.manager.state = state })
        return
      } catch {
        if (signal.aborted || generation !== this.generation) return
        this.manager.state = 'retrying'
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
          const timer = setTimeout(done, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)))
          timer.unref(); signal.addEventListener('abort', done, { once: true })
        })
      }
    }
  }
}
export default CompanionRemoteAccess
