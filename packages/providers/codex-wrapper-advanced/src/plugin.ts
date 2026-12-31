/** Cordis plugin wiring Codex Wrapper Advanced provider instances, credentials, catalogs, accounts, and routes. */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Volatile, VolatileSnapshot } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-config-editor'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  LlmError,
  LlmProviderFamilyId,
  LlmProviderInstanceId,
  resolveRetryPolicy,
  RetryPolicySchema,
} from '@deepseek-ai/dsh-llm'
import type {
  AdapterRegistrationHandle,
  LlmProviderFamilyController,
  LlmProviderInstance,
  LlmProviderInstanceSave,
  RetryPolicyConfig,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@dsh-companion/model-policy'
import type {
  CompanionProviderAccountRegistration,
  CompanionProviderAccountSource,
} from '@dsh-companion/provider-account'
import type {
  CompanionProviderCatalogRegistration,
  CompanionProviderCatalogSource,
  CompanionProviderId as CompanionProviderRouteId,
} from '@dsh-companion/provider-catalog'
import { CompanionProviderId, requireProviderApiKey } from '@dsh-companion/provider-catalog'
import type {} from '@dsh-companion/image-generation'
import { CodexImageAdapter } from './image.js'
import { CodexAccountProjection } from './account.js'
import { CodexWrapperAdvancedAdapter } from './adapter.js'
import type { CodexAdapterGeneration } from './adapter.js'
import {
  CODEX_WRAPPER_ADVANCED_PROVIDER,
  CodexCatalogGeneration,
  decodeCodexCatalogPayload,
  projectCompanionCatalog,
} from './catalog.js'
import type { CodexWireCatalog } from './wire/types.js'
import { CodexWireClient, normalizeServiceRoot } from './wire/client.js'

/** DSH Settings namespace owned by this provider family. */
export const CODEX_WRAPPER_ADVANCED_SETTINGS_NAMESPACE = 'dsh-companion-provider-codex-wrapper-advanced'
/** Legacy credential reference retained only for explicit manual migration. */
export const DEFAULT_CODEX_WRAPPER_ADVANCED_API_KEY_REF = 'CODEX_WRAPPER_ADVANCED_API_KEY'
/** Installed Codex Wrapper Advanced family identity. */
export const CODEX_WRAPPER_ADVANCED_FAMILY_ID = LlmProviderFamilyId(CODEX_WRAPPER_ADVANCED_PROVIDER)

/** One stored Codex Wrapper Advanced provider instance. */
export interface CodexWrapperAdvancedInstanceConfig {
  /** Editable display name; route and instance identities remain unchanged. */
  displayName?: string
  /** Whether this instance publishes its DSH route. */
  enabled?: boolean
  /** Stable route identity; written once and retained across edits. */
  provider?: string
  /** CodexWrapperAdvanced-compatible API root. */
  baseURL?: string
  /** DSH credential reference holding the API key. */
  apiKeyEnv?: string
  /** Provider-owned retry policy captured with route registration. */
  retryPolicy?: RetryPolicyConfig
}

/** User-configurable Codex Wrapper Advanced family state. */
export interface Config {
  /** Configured instances by opaque DSH-owned identity. */
  instances: Volatile<Record<string, CodexWrapperAdvancedInstanceConfig>>
  /** Retired identities that may never be rebound to another route. */
  retiredInstanceIds: Volatile<string[]>
}

const InstanceConfig: z<CodexWrapperAdvancedInstanceConfig> = z.object({
  displayName: z.string().default('Codex Wrapper Advanced'),
  enabled: z.boolean().default(false),
  provider: z.string(),
  baseURL: z.string(),
  apiKeyEnv: z.string().role('credential-ref'),
  retryPolicy: RetryPolicySchema.default({
    mode: 'normal', maxRetries: 3,
    retryableCodes: ['PROVIDER_UNAVAILABLE', 'TRANSPORT', 'STREAM_CLOSED', 'TIMEOUT', 'RATE_LIMIT', 'EMPTY_RESPONSE'],
    backoff: { initialDelayMs: 2000, maxDelayMs: 10000, jitterRatio: 0.1 },
  }),
})

/** Runtime schema for Codex Wrapper Advanced family settings. */
export const Config = z.object({
  instances: z.dict(InstanceConfig).default({}).volatile(),
  retiredInstanceIds: z.array(z.string()).default([]).volatile(),
})

/** Cordis plugin identity. */
export const name = 'dsh-companion/provider-codex-wrapper-advanced'
/** Required canonical DSH and Companion services. */
export const inject = [
  'llm', 'credentials', 'configEditor', 'companionProviderCatalog', 'companionProviderAccounts', 'companionModelPolicy',
]

interface ResolvedInstanceConfig {
  readonly displayName: string
  readonly enabled: boolean
  readonly provider: CompanionProviderRouteId
  readonly baseURL: string
  readonly apiKeyEnv: CredentialRef
  readonly retryPolicy: ReturnType<typeof resolveRetryPolicy>
}

/** Register the settings-driven Codex Wrapper Advanced provider family. */
export function apply(ctx: Context, config: Config): () => Promise<void> {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const runtimes = new Map<string, CodexWrapperAdvancedInstanceRuntime>()
  const draining = new Set<Promise<void>>()

  const reconcile = (): void => {
    const configured = config.instances.get()
    validateConfig({ instances: configured, retiredInstanceIds: config.retiredInstanceIds.get() })
    for (const [id, runtime] of runtimes) {
      if (configured[id] !== undefined) continue
      const disposal = runtime.dispose()
      draining.add(disposal)
      void disposal.finally(() => draining.delete(disposal))
      runtimes.delete(id)
    }
    for (const [id, value] of Object.entries(configured)) {
      const resolved = resolveInstance(id, value)
      const runtime = runtimes.get(id)
      if (runtime === undefined) runtimes.set(id, new CodexWrapperAdvancedInstanceRuntime(ctx, resolved))
      else runtime.update(resolved)
    }
  }

  const controller: LlmProviderFamilyController = {
    listInstances: async () => Promise.all(Object.entries(config.instances.get()).map(async ([id, value]) => {
      const resolved = resolveInstance(id, value)
      const credential = await ctx.credentials.describe(resolved.apiKeyEnv)
      const active = ctx.llm.listProviders().some(provider => provider.id === resolved.provider)
      return projectInstance(id, resolved, credential.configured, active)
    })),
    saveAndTest: (save, signal) => saveAndTest(ctx, config, save, signal),
    deleteInstance: (instanceId, signal) => deleteInstance(ctx, config, instanceId, signal),
  }
  const family = ctx.llm.registerProviderFamily({
    id: CODEX_WRAPPER_ADVANCED_FAMILY_ID,
    displayName: 'Codex Wrapper Advanced',
    maxInstances: null,
    settingsNs: CODEX_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
    instancesPath: ['instances'],
  }, controller)

  reconcile()
  ctx.on('loader/volatile-update', () => {
    reconcile()
    family.changed()
  })
  ctx.on('credentials/reference-updated', (ref) => {
    for (const runtime of runtimes.values()) runtime.credentialUpdated(ref)
  })

  return async () => {
    family()
    const disposing = [...runtimes.values()].map(runtime => runtime.dispose())
    runtimes.clear()
    await Promise.all([...disposing, ...draining])
  }
}

class CodexWrapperAdvancedInstanceRuntime {
  private config: ResolvedInstanceConfig
  private adapterRegistration: AdapterRegistrationHandle | undefined
  private catalogRegistration: CompanionProviderCatalogRegistration<CodexWireCatalog> | undefined
  private accountRegistration: CompanionProviderAccountRegistration | undefined
  private accountProjection: CodexAccountProjection | undefined
  private sourceIdentityValue: string | undefined
  private generationQueue: Promise<void> = Promise.resolve()
  private epoch = 0
  private disposed = false
  private imageRegistration: (() => void) | undefined
  private imageScope: (() => void) | undefined
  private syncImages: (() => void) | undefined
  private readonly adapter: CodexWrapperAdvancedAdapter

  constructor(private readonly ctx: Context, config: ResolvedInstanceConfig) {
    this.config = config
    this.adapter = new CodexWrapperAdvancedAdapter({
      provider: config.provider,
      displayName: () => this.config.displayName,
      generation: signal => this.queueGeneration(signal),
      retryPolicy: () => this.config.retryPolicy,
      imageUrl: async (ref, signal) => {
        const attachments = this.ctx.get('attachments')
        if (attachments === undefined) throw new LlmError('Codex image input requires attachments', 'UNSUPPORTED_CONTENT')
        const image = await attachments.readImage(ref, signal)
        return `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      },
      modelEnabled: (provider, model) => this.ctx.companionModelPolicy.isEnabled(provider, model, CODEX_WRAPPER_ADVANCED_PROVIDER),
    })
    const imageFiber = ctx.inject(['companionImages'], child => {
      const sync = (): void => {
        this.imageRegistration?.()
        this.imageRegistration = undefined
        if (this.disposed || !this.config.enabled) return
        const adapter = new CodexImageAdapter({ connection: async () => {
          if (this.disposed || !this.config.enabled) throw new Error('Image account is unavailable')
          const credential = await this.ctx.credentials.resolve(this.config.apiKeyEnv)
          if (credential === undefined) throw new Error('Image account credential is unavailable')
          return { baseURL: this.config.baseURL, apiKey: requireProviderApiKey(credential.value, 'provider-codex-wrapper-advanced', this.config.apiKeyEnv) }
        } })
        this.imageRegistration = child.companionImages.register({
          id: this.config.provider, accountProvider: this.config.provider,
          displayName: this.config.displayName, model: 'gpt-image-2', operations: ['generate', 'edit'],
          run: (request, signal) => adapter.run(request, signal),
        })
      }
      this.syncImages = sync
      sync()
      child.effect(() => () => { this.imageRegistration?.(); this.imageRegistration = undefined; this.syncImages = undefined })
    })
    this.imageScope = () => { void imageFiber.dispose() }
    this.warm()
  }

  update(config: ResolvedInstanceConfig): void {
    if (config.provider !== this.config.provider) {
      throw new LlmError('Codex Wrapper Advanced instance route identity cannot change', 'INVALID_CONFIG')
    }
    if (JSON.stringify(config) === JSON.stringify(this.config)) return
    this.epoch += 1
    this.config = config
    this.syncImages?.()
    this.disposeSources()
    this.syncRoute(false)
    this.warm()
  }

  credentialUpdated(ref: CredentialRef): void {
    if (ref !== this.config.apiKeyEnv) return
    this.epoch += 1
    this.disposeSources()
    this.syncRoute(false)
    this.warm()
  }

  private syncRoute(active: boolean): void {
    const routes = active && this.config.enabled ? [this.config.provider] : []
    if (this.adapterRegistration === undefined) {
      if (routes.length > 0) this.adapterRegistration = this.ctx.llm.registerAdapter(routes, this.adapter)
    } else {
      this.adapterRegistration.replace(routes)
    }
    if (routes.length === 0) this.disposeSources()
  }

  private warm(): void {
    if (!this.config.enabled) { this.syncRoute(false); return }
    const epoch = this.epoch
    void this.queueGeneration(undefined).then(
      () => { if (epoch === this.epoch) this.syncRoute(true) },
      (error: unknown) => {
        if (epoch !== this.epoch) return
        this.syncRoute(false)
        this.ctx.logger.warn('Codex Wrapper Advanced provider refresh failed')
      },
    )
  }

  private queueGeneration<T extends AbortSignal | undefined>(signal: T): Promise<CodexAdapterGeneration> {
    let result: CodexAdapterGeneration | undefined
    const operation = this.generationQueue.then(async () => {
      if (this.disposed) throw new LlmError('Codex Wrapper Advanced provider was disposed', 'NO_ADAPTER')
      result = await this.resolveGeneration(signal)
    })
    this.generationQueue = operation.then(() => undefined, () => undefined)
    return operation.then(() => {
      if (result === undefined) throw new Error('Codex Wrapper Advanced generation did not resolve')
      return result
    })
  }

  private async resolveClient(): Promise<{ readonly apiKey: string; readonly client: CodexWireClient; readonly identity: string }> {
    if (!this.config.enabled) throw new LlmError('Codex Wrapper Advanced provider is disabled', 'NO_ADAPTER')
    const credential = await this.ctx.credentials.resolve(this.config.apiKeyEnv)
    if (credential === undefined) {
      throw new LlmError(`Codex Wrapper Advanced has no credential for ${this.config.apiKeyEnv}`, 'MISSING_CREDENTIAL')
    }
    const apiKey = requireProviderApiKey(credential.value, 'provider-codex-wrapper-advanced', this.config.apiKeyEnv)
    return {
      apiKey,
      client: new CodexWireClient({ baseURL: this.config.baseURL, apiKey }),
      identity: sourceIdentity(this.config.baseURL, apiKey),
    }
  }

  private async resolveGeneration(signal?: AbortSignal): Promise<CodexAdapterGeneration> {
    signal?.throwIfAborted()
    const epoch = this.epoch
    const { client, identity } = await this.resolveClient()
    if (epoch !== this.epoch || this.disposed) throw new LlmError('Codex generation changed', 'NO_ADAPTER')
    signal?.throwIfAborted()
    this.ensureSources(identity, client)
    let catalog = this.catalogRegistration?.current()
    if (catalog === undefined) {
      await this.ctx.companionProviderCatalog.refresh(this.config.provider)
      catalog = this.catalogRegistration?.current()
    }
    if (epoch !== this.epoch || this.disposed) throw new LlmError('Codex generation changed', 'NO_ADAPTER')
    if (catalog === undefined) throw new LlmError('Codex Wrapper Advanced catalog refresh produced no generation', 'INVALID_CATALOG')
    const registration = this.accountRegistration
    const projection = this.accountProjection
    return { client, catalog: new CodexCatalogGeneration(catalog.payload, this.config.provider),
      onLimits: limits => {
        if (epoch === this.epoch && !this.disposed && registration !== undefined && projection !== undefined) {
          registration.publish(projection.acceptTurn(limits))
        }
      },
    }
  }

  private ensureSources(identity: string, client: CodexWireClient): void {
    if (this.sourceIdentityValue === identity) return
    const catalog = catalogSource(this.config.provider, identity, client)
    const projection = new CodexAccountProjection(this.config.provider)
    this.accountProjection = projection
    const account = accountSource(this.config.provider, identity, client, projection)
    if (this.catalogRegistration === undefined) this.catalogRegistration = this.ctx.companionProviderCatalog.register(catalog)
    else this.catalogRegistration.replace(catalog)
    if (this.accountRegistration === undefined) this.accountRegistration = this.ctx.companionProviderAccounts.register(account)
    else this.accountRegistration.replace(account)
    this.sourceIdentityValue = identity
  }

  private disposeSources(): void {
    this.catalogRegistration?.cancelRefresh()
    this.accountRegistration?.cancelRefresh()
    this.catalogRegistration?.()
    this.accountRegistration?.()
    this.catalogRegistration = undefined
    this.accountRegistration = undefined
    this.accountProjection = undefined
    this.sourceIdentityValue = undefined
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.imageScope?.()
    this.imageScope = undefined
    this.imageRegistration?.()
    this.imageRegistration = undefined
    this.epoch += 1
    this.adapterRegistration?.()
    this.adapterRegistration = undefined
    this.disposeSources()
    await this.generationQueue
  }
}

async function saveAndTest(
  ctx: Context,
  config: Config,
  save: LlmProviderInstanceSave,
  signal?: AbortSignal,
): Promise<LlmProviderInstance> {
  signal?.throwIfAborted()
  const instances = config.instances.get()
  const retired = new Set(config.retiredInstanceIds.get())
  const id = String(save.instanceId)
  if (save.create && retired.has(id)) throw new LlmError('Codex Wrapper Advanced instance identity was retired', 'INVALID_CONFIG')
  const previous = instances[id]
  const input = decodeDraft(save.draft.config)
  const previousResolved = previous === undefined ? undefined : resolveInstance(id, previous)
  const provider = previousResolved?.provider ?? routeId(id)
  const displayName = save.draft.displayName
  let nextRef = previousResolved?.apiKeyEnv
  let stagedRef: CredentialRef | undefined
  let apiKey: string
  if (save.draft.credential?.kind === 'replace') {
    apiKey = requireProviderApiKey(save.draft.credential.value, 'provider-codex-wrapper-advanced', 'submitted credential')
    const generation = randomUUID().replaceAll('-', '_')
    stagedRef = credentialRef(`DSH_COMPANION_CODEX_WRAPPER_ADVANCED_${id.replace(/[^A-Za-z0-9]/gu, '_')}_${generation}`)
    nextRef = stagedRef
  } else {
    if (save.draft.credential?.kind === 'remove') {
      throw new LlmError('Codex Wrapper Advanced requires a credential; replace it instead of removing it', 'MISSING_CREDENTIAL')
    }
    if (nextRef === undefined) throw new LlmError('A new Codex Wrapper Advanced instance requires a credential', 'MISSING_CREDENTIAL')
    const resolved = await ctx.credentials.resolve(nextRef)
    if (resolved === undefined) throw new LlmError('The Codex Wrapper Advanced credential is not configured', 'MISSING_CREDENTIAL')
    apiKey = requireProviderApiKey(resolved.value, 'provider-codex-wrapper-advanced', nextRef)
  }
  const candidate = resolveInstance(id, {
    ...previous,
    ...input,
    displayName,
    enabled: save.draft.enabled,
    provider,
    apiKeyEnv: nextRef,
  })
  const client = new CodexWireClient({ baseURL: candidate.baseURL, apiKey })
  await client.info(signal)
  const catalog = await client.models(signal)
  if (catalog.models.length === 0) throw new LlmError('Codex Wrapper Advanced returned an empty model catalog', 'INVALID_CATALOG')
  await client.usage(signal)
  if (stagedRef !== undefined) await ctx.credentials.set(stagedRef, apiKey)
  try {
    await replaceConfig(ctx, { ...instances, [id]: storedInstance(candidate) }, [...retired])
  } catch (error) {
    if (stagedRef !== undefined) await ctx.credentials.unset(stagedRef)
    throw error
  }
  if (stagedRef !== undefined && previousResolved?.apiKeyEnv !== undefined
    && previousResolved.apiKeyEnv !== stagedRef && ownsCredential(previousResolved.apiKeyEnv)) {
    await ctx.credentials.unset(previousResolved.apiKeyEnv)
  }
  const active = ctx.llm.listProviders().some(registered => registered.id === candidate.provider)
  return projectInstance(id, candidate, true, active)
}

async function deleteInstance(
  ctx: Context,
  config: Config,
  instanceId: LlmProviderInstanceId,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const instances = { ...config.instances.get() }
  const previous = instances[instanceId]
  if (previous === undefined) throw new LlmError('Codex Wrapper Advanced instance does not exist', 'NO_PROVIDER_INSTANCE')
  const resolved = resolveInstance(instanceId, previous)
  delete instances[instanceId]
  const retired = new Set(config.retiredInstanceIds.get())
  retired.add(instanceId)
  await replaceConfig(ctx, instances, [...retired])
  if (ownsCredential(resolved.apiKeyEnv)) await ctx.credentials.unset(resolved.apiKeyEnv)
}

async function replaceConfig(
  ctx: Context,
  instances: Readonly<Record<string, VolatileSnapshot<CodexWrapperAdvancedInstanceConfig>>>,
  retiredInstanceIds: string[],
): Promise<void> {
  const entry = ctx.fiber.entry ?? ctx.configEditor.entries().find(candidate => candidate.fiber === ctx.fiber)
  if (entry === undefined) throw new LlmError('Codex Wrapper Advanced configuration entry is unavailable', 'INVALID_CONFIG')
  await ctx.configEditor.edit(entry, current => ({ ...current, instances, retiredInstanceIds }))
}

function decodeDraft(value: Readonly<Record<string, unknown>>): CodexWrapperAdvancedInstanceConfig {
  const allowed = new Set(['baseURL', 'retryPolicy'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new LlmError(`Codex Wrapper Advanced config field "${key}" is not editable`, 'INVALID_CONFIG')
  }
  const input = value as CodexWrapperAdvancedInstanceConfig
  if (Object.hasOwn(value, 'retryPolicy')) {
    resolveRetryPolicy(input.retryPolicy, 'Codex Wrapper Advanced draft retryPolicy')
  }
  return input
}

function storedInstance(config: ResolvedInstanceConfig): CodexWrapperAdvancedInstanceConfig {
  return {
    displayName: config.displayName,
    enabled: config.enabled,
    provider: config.provider,
    baseURL: config.baseURL,
    apiKeyEnv: config.apiKeyEnv,
    retryPolicy: config.retryPolicy.mode === 'normal'
      ? {
          mode: 'normal',
          maxRetries: config.retryPolicy.maxRetries,
          retryableCodes: [...config.retryPolicy.retryableCodes],
          backoff: {
            initialDelayMs: config.retryPolicy.initialDelayMs,
            maxDelayMs: config.retryPolicy.maxDelayMs,
            jitterRatio: config.retryPolicy.jitterRatio,
          },
        }
      : {
          mode: 'always',
          backoff: {
            initialDelayMs: config.retryPolicy.initialDelayMs,
            maxDelayMs: config.retryPolicy.maxDelayMs,
            jitterRatio: config.retryPolicy.jitterRatio,
          },
        },
  }
}

function projectInstance(
  id: string,
  config: ResolvedInstanceConfig,
  configured: boolean,
  active: boolean,
): LlmProviderInstance {
  return {
    id: LlmProviderInstanceId(id),
    familyId: CODEX_WRAPPER_ADVANCED_FAMILY_ID,
    provider: config.provider,
    displayName: config.displayName,
    enabled: config.enabled,
    active,
    settingsNs: CODEX_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
    settingsPath: ['instances', id],
    credential: configured ? 'configured' : 'missing',
  }
}

function catalogSource(
  provider: CompanionProviderRouteId,
  identity: string,
  client: CodexWireClient,
): CompanionProviderCatalogSource<CodexWireCatalog> {
  return {
    provider,
    identity,
    load: async signal => { await client.info(signal); return client.models(signal) },
    decode: decodeCodexCatalogPayload,
    project: (catalog) => {
      const projected = projectCompanionCatalog(catalog)
      return { ...projected, provider: CompanionProviderId(provider) }
    },
  }
}

function accountSource(
  provider: CompanionProviderRouteId,
  identity: string,
  client: CodexWireClient,
  projection: CodexAccountProjection,
): CompanionProviderAccountSource {
  return { provider, identity, refresh: async signal => projection.acceptUsage(await client.usage(signal)) }
}

function validateConfig(config: {
  readonly instances: Readonly<Record<string, VolatileSnapshot<CodexWrapperAdvancedInstanceConfig>>>
  readonly retiredInstanceIds: readonly string[]
}): void {
  const retired = new Set(config.retiredInstanceIds)
  if (retired.size !== config.retiredInstanceIds.length) {
    throw new LlmError('Codex Wrapper Advanced retired instance ids must be unique', 'INVALID_CONFIG')
  }
  const routes = new Set<string>()
  const refs = new Set<string>()
  for (const [id, value] of Object.entries(config.instances)) {
    if (retired.has(id)) throw new LlmError(`Codex Wrapper Advanced instance ${id} is retired`, 'INVALID_CONFIG')
    const resolved = resolveInstance(id, value)
    if (routes.has(resolved.provider)) throw new LlmError(`Codex Wrapper Advanced route ${resolved.provider} is duplicated`, 'INVALID_CONFIG')
    routes.add(resolved.provider)
    if (refs.has(resolved.apiKeyEnv)) throw new LlmError('Codex instances require independent credential references', 'INVALID_CONFIG')
    refs.add(resolved.apiKeyEnv)
  }
}

function resolveInstance(id: string, config: VolatileSnapshot<CodexWrapperAdvancedInstanceConfig>): ResolvedInstanceConfig {
  if (id.length === 0) throw new LlmError('Codex Wrapper Advanced instance id must be non-empty', 'INVALID_CONFIG')
  const allowed = new Set(['displayName', 'enabled', 'provider', 'baseURL', 'apiKeyEnv', 'retryPolicy'])
  for (const key of Object.keys(config)) {
    if (!allowed.has(key)) throw new LlmError(`Unknown Codex instance config field: ${key}`, 'INVALID_CONFIG')
  }
  const provider = CompanionProviderId(config.provider ?? '')
  const apiKeyEnv = config.apiKeyEnv
  if (provider.length === 0 || apiKeyEnv === undefined || apiKeyEnv.length === 0) {
    throw new LlmError(`Codex Wrapper Advanced instance ${id} needs stable provider and credential references`, 'INVALID_CONFIG')
  }
  const displayName = config.displayName?.trim() ?? 'Codex Wrapper Advanced'
  if (displayName.length === 0) throw new LlmError(`Codex Wrapper Advanced instance ${id} needs a display name`, 'INVALID_CONFIG')
  return {
    displayName,
    enabled: config.enabled ?? false,
    provider,
    baseURL: normalizeServiceRoot(config.baseURL ?? ''),
    apiKeyEnv: credentialRef(apiKeyEnv),
    retryPolicy: resolveRetryPolicy(detachRetryPolicy(config.retryPolicy) ?? {
      mode: 'normal', maxRetries: 3,
      retryableCodes: ['PROVIDER_UNAVAILABLE', 'TRANSPORT', 'STREAM_CLOSED', 'TIMEOUT', 'RATE_LIMIT', 'EMPTY_RESPONSE'],
      backoff: { initialDelayMs: 2000, maxDelayMs: 10000, jitterRatio: 0.1 },
    }, `provider-codex-wrapper-advanced ${id} retryPolicy`),
  }
}

function detachRetryPolicy(
  value: VolatileSnapshot<RetryPolicyConfig> | undefined,
): RetryPolicyConfig | undefined {
  if (value === undefined) return undefined
  return value.mode === 'normal'
    ? {
        mode: 'normal',
        ...value.maxRetries === undefined ? {} : { maxRetries: value.maxRetries },
        ...value.retryableCodes === undefined ? {} : { retryableCodes: [...value.retryableCodes] },
        ...value.backoff === undefined ? {} : { backoff: { ...value.backoff } },
      }
    : {
        mode: 'always',
        ...value.backoff === undefined ? {} : { backoff: { ...value.backoff } },
      }
}

function ownsCredential(ref: CredentialRef): boolean {
  return ref.startsWith('DSH_COMPANION_CODEX_WRAPPER_ADVANCED_')
}

function routeId(instanceId: string): string {
  return CompanionProviderId(`codex-wrapper-advanced-${instanceId}`)
}

function sourceIdentity(baseURL: string, apiKey: string): string {
  return createHash('sha256').update('codex-wrapper-advanced-source-v1\0').update(baseURL).update('\0').update(apiKey).digest('hex')
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
