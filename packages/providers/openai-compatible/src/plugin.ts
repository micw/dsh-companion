/** Cordis plugin wiring OpenAI-compatible provider instances, credentials, catalogs, accounts, and routes. */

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
  CompanionProviderCatalogRegistration,
  CompanionProviderCatalogSource,
  CompanionProviderId as CompanionProviderRouteId,
} from '@dsh-companion/provider-catalog'
import { CompanionProviderId, requireProviderApiKey } from '@dsh-companion/provider-catalog'
import { OpenAICompatibleAdapter } from './adapter.js'
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAICompatibleCatalogGeneration,
  decodeOpenAICompatibleCatalog,
  projectOpenAICompatibleCatalog,
} from './catalog.js'
import type { OpenAICompatibleCatalog } from './catalog.js'
import { OpenAICompatibleClient } from './client.js'
import { decodeExplicitModels } from './catalog.js'
import type { Protocol, ExplicitModel } from './catalog.js'

/** DSH Settings namespace owned by this provider family. */
export const OPENAI_COMPATIBLE_SETTINGS_NAMESPACE = 'dsh-companion-provider-openai-compatible'
/** Legacy credential reference retained only for explicit manual migration. */
export const DEFAULT_OPENAI_COMPATIBLE_API_KEY_REF = 'OPENAI_COMPATIBLE_API_KEY'
/** Installed OpenAICompatible family identity. */
export const OPENAI_COMPATIBLE_FAMILY_ID = LlmProviderFamilyId(OPENAI_COMPATIBLE_PROVIDER)

/** One stored OpenAI-compatible provider instance. */
export interface OpenAICompatibleInstanceConfig {
  /** Editable display name; route and instance identities remain unchanged. */
  displayName?: string
  /** Whether this instance publishes its DSH route. */
  enabled?: boolean
  /** Stable route identity; written once and retained across edits. */
  provider?: string
  /** OpenAICompatible-compatible API root. */
  baseURL?: string
  protocol?: Protocol
  models?: ExplicitModel[]
  /** DSH credential reference holding the API key. */
  apiKeyEnv?: string
  /** Provider-owned retry policy captured with route registration. */
  retryPolicy?: RetryPolicyConfig
  /** Maximum idle interval while one streamed read is outstanding. */
  catalogTtlMs?: number
  streamIdleTimeoutMs?: number
  /** Maximum retained image occurrences passed to PiAiAdapter. */
  maxRequestImages?: number
  /** Count overflow offload step, no greater than maxRequestImages. */
  imageOffloadCountQuantum?: number
  /** Aggregate base64 image payload bound passed to PiAiAdapter. */
  maxRequestImageBytes?: number
  /** Fixed divisor used to share the aggregate base64 budget. */
  requestImageBudgetCount?: number
  /** Optional per-image width and height ceiling. */
  requestImageMaxDimension?: number
  /** Per-image pixel budget passed to PiAiAdapter. */
  requestImagePixelBudget?: number
  /** Per-image encoded-byte cap passed to PiAiAdapter. */
  requestImageMaxBytes?: number
}

/** User-configurable OpenAICompatible family state. */
export interface Config {
  /** Configured instances by opaque DSH-owned identity. */
  instances: Volatile<Record<string, OpenAICompatibleInstanceConfig>>
  /** Retired identities that may never be rebound to another route. */
  retiredInstanceIds: Volatile<string[]>
}

function instanceConfig(allowModelOverrides: boolean): z<OpenAICompatibleInstanceConfig> {
  return z.object({
  displayName: z.string(),
  enabled: z.boolean().default(false),
  provider: z.string(),
  baseURL: z.string(),
  apiKeyEnv: z.string().role('credential-ref'),
  protocol: z.union(['openai-completions', 'openai-responses']),
  ...(allowModelOverrides ? { models: z.array(z.any()) } : {}),
  retryPolicy: RetryPolicySchema,
  catalogTtlMs: z.number().step(1).min(1),
   streamIdleTimeoutMs: z.number().step(1).min(1).default(300_000),
  maxRequestImages: z.number().step(1).min(1).default(50),
  imageOffloadCountQuantum: z.number().step(1).min(1),
  maxRequestImageBytes: z.number().step(1).min(1).default(20 * 1024 * 1024),
  requestImageBudgetCount: z.number().step(1).min(1).default(20),
  requestImageMaxDimension: z.number().step(1).min(1),
  requestImagePixelBudget: z.number().step(1).min(1).default(2048 * 2048),
  requestImageMaxBytes: z.number().step(1).min(1).default(1024 * 1024),
  })
}

/** Runtime schema for OpenAICompatible family settings. */
export const Config = z.object({
  instances: z.dict(instanceConfig(true)).default({}).volatile(),
  retiredInstanceIds: z.array(z.string()).default([]).volatile(),
})

/** Cordis plugin identity. */
export const name = 'dsh-companion/provider-openai-compatible'
/** Required canonical DSH and Companion services. */
export const inject = [
  'llm', 'credentials', 'configEditor', 'companionProviderCatalog', 'companionModelPolicy',
]

interface ResolvedInstanceConfig {
  readonly displayName: string
  readonly enabled: boolean
  readonly provider: CompanionProviderRouteId
  readonly baseURL: string
  readonly apiKeyEnv: CredentialRef | undefined
  readonly protocol: Protocol
  readonly models: ExplicitModel[] | undefined
  readonly retryPolicy: ReturnType<typeof resolveRetryPolicy>
  readonly catalogTtlMs: number | undefined
  readonly streamIdleTimeoutMs: number
  readonly maxRequestImages: number
  readonly imageOffloadCountQuantum: number
  readonly maxRequestImageBytes: number
  readonly requestImageBudgetCount: number
  readonly requestImageMaxDimension?: number
  readonly requestImagePixelBudget: number
  readonly requestImageMaxBytes: number
}

/** Per-family policy; lifecycle and persistence stay shared while catalog engines remain native. */
export interface ProfileSpec {
  id: string
  displayName: string
  settingsNamespace: string
  defaultBaseURL?: string
  defaultProtocol?: Protocol
  allowedProtocols?: readonly Protocol[]
  /** Only Custom supports operator-supplied model metadata. Defaults to true for factory compatibility. */
  allowModelOverrides?: boolean
  defaultCatalogTtlMs?: number
  credentialRequired?: boolean
  createClient?: (options: { baseURL: string; apiKey: string; models: ExplicitModel[] | undefined }) => ProfileClient
}
export interface ProfileClient {
  readonly apiKey: string
  models(signal?: AbortSignal): Promise<unknown>
}

/** Each invocation is a separate top-level loader entry and owns exactly one settings namespace. */
export function createProfilePlugin(profile: ProfileSpec) {
  const allowModelOverrides = profile.allowModelOverrides !== false
  const ProfileConfig = z.object({
    instances: z.dict(instanceConfig(allowModelOverrides)).default({}).volatile(),
    retiredInstanceIds: z.array(z.string()).default([]).volatile(),
  })
  const OPENAI_COMPATIBLE_PROVIDER = profile.id
  const OPENAI_COMPATIBLE_FAMILY_ID = LlmProviderFamilyId(profile.id)
  const OPENAI_COMPATIBLE_SETTINGS_NAMESPACE = profile.settingsNamespace
  const credentialPrefix = `DSH_COMPANION_${profile.id.toUpperCase().replaceAll('-', '_')}_`
  const createClient = profile.createClient ?? (options => new OpenAICompatibleClient(options))
  /** Register the settings-driven OpenAI-compatible provider family. */
  function apply(ctx: Context, config: Config): () => Promise<void> {
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    })
    const runtimes = new Map<string, OpenAICompatibleInstanceRuntime>()

    const reconcile = (): void => {
      const configured = config.instances.get()
      validateConfig({ instances: configured, retiredInstanceIds: config.retiredInstanceIds.get() })
      for (const [id, runtime] of runtimes) {
        if (configured[id] !== undefined) continue
        runtime.dispose()
        runtimes.delete(id)
      }
      for (const [id, value] of Object.entries(configured)) {
        const resolved = resolveInstance(id, value)
        const runtime = runtimes.get(id)
        if (runtime === undefined) runtimes.set(id, new OpenAICompatibleInstanceRuntime(ctx, resolved))
        else runtime.update(resolved)
      }
    }

    const controller: LlmProviderFamilyController = {
      listInstances: async () => Promise.all(Object.entries(config.instances.get()).map(async ([id, value]) => {
        const resolved = resolveInstance(id, value)
        const credential = resolved.apiKeyEnv === undefined ? { configured: false } : await ctx.credentials.describe(resolved.apiKeyEnv)
        const active = ctx.llm.listProviders().some(provider => provider.id === resolved.provider)
        return projectInstance(id, resolved, credential.configured, active)
      })),
      saveAndTest: (save, signal) => saveAndTest(ctx, config, save, signal),
      deleteInstance: (instanceId, signal) => deleteInstance(ctx, config, instanceId, signal),
    }
    const family = ctx.llm.registerProviderFamily({
      id: OPENAI_COMPATIBLE_FAMILY_ID,
      displayName: profile.displayName,
      maxInstances: null,
      settingsNs: OPENAI_COMPATIBLE_SETTINGS_NAMESPACE,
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
      await Promise.all(disposing)
    }
  }

  class OpenAICompatibleInstanceRuntime {
    private config: ResolvedInstanceConfig
    private adapterRegistration: AdapterRegistrationHandle | undefined
    private catalogRegistration: CompanionProviderCatalogRegistration<OpenAICompatibleCatalog> | undefined
    private sourceIdentityValue: string | undefined
    private generationQueue: Promise<void> = Promise.resolve()
    private epoch = 0
    private disposed = false
    private readonly adapter: OpenAICompatibleAdapter

    constructor(private readonly ctx: Context, config: ResolvedInstanceConfig) {
      this.config = config
      this.adapter = new OpenAICompatibleAdapter({
        provider: config.provider,
        displayName: () => this.config.displayName,
        generation: signal => this.queueGeneration(signal),
        retryPolicy: () => this.config.retryPolicy,
        limits: () => this.config,
        resolveAttachments: () => this.ctx.get('attachments'),
        modelEnabled: (provider, model) => this.ctx.companionModelPolicy.isEnabled(provider, model, OPENAI_COMPATIBLE_PROVIDER),
      })
      this.warm()
    }

    update(config: ResolvedInstanceConfig): void {
      if (config.provider !== this.config.provider) {
        throw new LlmError('OpenAI-compatible instance route identity cannot change', 'INVALID_CONFIG')
      }
      this.epoch += 1
      this.config = config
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
          this.ctx.logger.warn('OpenAI-compatible provider refresh failed')
        },
      )
    }

    private queueGeneration<T extends AbortSignal | undefined>(signal: T): Promise<OpenAICompatibleCatalogGeneration> {
      let result: OpenAICompatibleCatalogGeneration | undefined
      const operation = this.generationQueue.then(async () => {
        if (this.disposed) throw new LlmError('OpenAI-compatible provider was disposed', 'NO_ADAPTER')
        result = await this.resolveGeneration(signal)
      })
      this.generationQueue = operation.then(() => undefined, () => undefined)
      return operation.then(() => {
        if (result === undefined) throw new Error('OpenAICompatible generation did not resolve')
        return result
      })
    }

    private async resolveClient(): Promise<{ readonly apiKey: string; readonly client: ProfileClient; readonly identity: string }> {
      if (!this.config.enabled) throw new LlmError('OpenAI-compatible provider is disabled', 'NO_ADAPTER')
      const credential = this.config.apiKeyEnv === undefined ? undefined : await this.ctx.credentials.resolve(this.config.apiKeyEnv)
      if (credential === undefined && this.config.apiKeyEnv !== undefined) {
        throw new LlmError(`OpenAICompatible has no credential for ${this.config.apiKeyEnv}`, 'MISSING_CREDENTIAL')
      }
      if (profile.credentialRequired && credential === undefined) throw new LlmError('API key is required', 'MISSING_CREDENTIAL')
      const apiKey = credential === undefined ? '' : requireProviderApiKey(credential.value, 'provider-openai-compatible', this.config.apiKeyEnv!)
      return {
        apiKey,
        client: createClient({ baseURL: this.config.baseURL, apiKey, models: this.config.models }),
        identity: sourceIdentity(this.config, apiKey),
      }
    }

    private async resolveGeneration(signal?: AbortSignal): Promise<OpenAICompatibleCatalogGeneration> {
      signal?.throwIfAborted()
      const epoch = this.epoch
      const { client, identity } = await this.resolveClient()
      if (epoch !== this.epoch) throw new LlmError('Provider configuration changed', 'INVALID_CONFIG')
      signal?.throwIfAborted()
      this.ensureSources(identity, client)
      let catalog = this.catalogRegistration?.current()
      const expired = (payload: OpenAICompatibleCatalog): boolean => this.config.catalogTtlMs !== undefined
        && (payload.fetchedAt === undefined || payload.fetchedAt > Date.now() || Date.now() - payload.fetchedAt >= this.config.catalogTtlMs)
      if (catalog === undefined || expired(catalog.payload)) {
        try { await this.ctx.companionProviderCatalog.refresh(this.config.provider) }
        catch (error) { if (catalog === undefined) throw error }
        catalog = this.catalogRegistration?.current()
      }
      if (epoch !== this.epoch) throw new LlmError('Provider configuration changed', 'INVALID_CONFIG')
      if (catalog === undefined) throw new LlmError('OpenAI-compatible catalog refresh produced no generation', 'INVALID_CATALOG')
      const payload = expired(catalog.payload)
        ? { ...catalog.payload, data: catalog.payload.data.map(({ pricing, ...model }) => model) }
        : catalog.payload
      return new OpenAICompatibleCatalogGeneration(payload, this.config.provider, this.config.baseURL, this.config.protocol, client.apiKey, this.config)
    }

    private ensureSources(identity: string, client: ProfileClient): void {
      if (this.sourceIdentityValue === identity) return
      const catalog = catalogSource(this.config.provider, identity, client)
      if (this.catalogRegistration === undefined) this.catalogRegistration = this.ctx.companionProviderCatalog.register(catalog)
      else this.catalogRegistration.replace(catalog)
      this.sourceIdentityValue = identity
    }

    private disposeSources(): void {
      this.catalogRegistration?.cancelRefresh()
      this.catalogRegistration?.()
      this.catalogRegistration = undefined
      this.sourceIdentityValue = undefined
    }

    async dispose(): Promise<void> {
      this.disposed = true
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
    if (save.create && retired.has(id)) throw new LlmError('OpenAI-compatible instance identity was retired', 'INVALID_CONFIG')
    const previous = instances[id]
    if (save.create ? previous !== undefined : previous === undefined) throw new LlmError('Invalid instance save identity', 'INVALID_CONFIG')
    const input = decodeDraft(save.draft.config)
    if (input.protocol !== undefined && profile.allowedProtocols !== undefined && !profile.allowedProtocols.includes(input.protocol)) {
      throw new LlmError('Protocol is not supported by this provider family', 'INVALID_CONFIG')
    }
    const previousResolved = previous === undefined ? undefined : resolveInstance(id, previous)
    const provider = previousResolved?.provider ?? routeId(id)
    const displayName = save.draft.displayName
    let nextRef = previousResolved?.apiKeyEnv
    let stagedRef: CredentialRef | undefined
    let apiKey = ''
    if (save.draft.credential?.kind === 'replace') {
      apiKey = requireProviderApiKey(save.draft.credential.value, 'provider-openai-compatible', 'submitted credential')
      const generation = randomUUID().replaceAll('-', '_')
      stagedRef = credentialRef(`${credentialPrefix}${id.replace(/[^A-Za-z0-9]/gu, '_')}_${generation}`)
      nextRef = stagedRef
    } else {
      if (save.draft.credential?.kind === 'remove') nextRef = undefined
      if (nextRef !== undefined) {
        const resolved = await ctx.credentials.resolve(nextRef)
        if (resolved === undefined) throw new LlmError('Credential is not configured', 'MISSING_CREDENTIAL')
        apiKey = requireProviderApiKey(resolved.value, 'provider-openai-compatible', nextRef)
      }
    }
    if (profile.credentialRequired && apiKey === '') throw new LlmError('API key is required', 'MISSING_CREDENTIAL')
    const { apiKeyEnv: discardedRef, ...previousWithoutCredential } = previous ?? {}
    const candidate = resolveInstance(id, {
      ...previousWithoutCredential,
      ...input,
      displayName,
      enabled: save.draft.enabled,
      provider,
      ...(nextRef === undefined ? {} : {apiKeyEnv: nextRef}),
    })
    const client = createClient({ baseURL: candidate.baseURL, apiKey, models: candidate.models })
    const catalog = decodeOpenAICompatibleCatalog(await client.models(signal))
    if (catalog.data.length === 0) throw new LlmError('OpenAI-compatible endpoint returned an empty model catalog', 'INVALID_CATALOG')
    if (stagedRef !== undefined) await ctx.credentials.set(stagedRef, apiKey)
    try {
      await replaceConfig(ctx, { ...instances, [id]: { ...storedInstance(candidate),
        ...!allowModelOverrides && previous !== undefined && Object.hasOwn(previous, 'models')
          ? { models: previous.models } : {},
      } }, [...retired])
    } catch (error) {
      if (stagedRef !== undefined) await ctx.credentials.unset(stagedRef)
      throw error
    }
    if (previousResolved?.apiKeyEnv !== undefined
      && previousResolved.apiKeyEnv !== nextRef && ownsCredential(previousResolved.apiKeyEnv)
      && !Object.entries(config.instances.get()).some(([otherId, instance]) => otherId !== id && instance.apiKeyEnv === previousResolved.apiKeyEnv)) {
      await ctx.credentials.unset(previousResolved.apiKeyEnv)
    }
    const active = ctx.llm.listProviders().some(registered => registered.id === candidate.provider)
    return projectInstance(id, candidate, nextRef !== undefined, active)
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
    if (previous === undefined) throw new LlmError('OpenAI-compatible instance does not exist', 'NO_PROVIDER_INSTANCE')
    const resolved = resolveInstance(instanceId, previous)
    delete instances[instanceId]
    const retired = new Set(config.retiredInstanceIds.get())
    retired.add(instanceId)
    await replaceConfig(ctx, instances, [...retired])
    if (resolved.apiKeyEnv !== undefined && ownsCredential(resolved.apiKeyEnv)
      && !Object.entries(config.instances.get()).some(([otherId, instance]) => otherId !== instanceId && instance.apiKeyEnv === resolved.apiKeyEnv)) {
      await ctx.credentials.unset(resolved.apiKeyEnv)
    }
  }

  async function replaceConfig(
    ctx: Context,
    instances: Readonly<Record<string, VolatileSnapshot<OpenAICompatibleInstanceConfig>>>,
    retiredInstanceIds: string[],
  ): Promise<void> {
    const entry = ctx.fiber.entry ?? ctx.configEditor.entries().find(candidate => candidate.fiber === ctx.fiber)
    if (entry === undefined) throw new LlmError('OpenAI-compatible configuration entry is unavailable', 'INVALID_CONFIG')
    await ctx.configEditor.edit(entry, current => ({ ...current, instances, retiredInstanceIds }))
  }

  function decodeDraft(value: Readonly<Record<string, unknown>>): OpenAICompatibleInstanceConfig {
    const allowed = new Set([
      'baseURL', 'protocol', ...(allowModelOverrides ? ['models'] : []), 'retryPolicy', 'streamIdleTimeoutMs', 'maxRequestImages', 'imageOffloadCountQuantum', 'maxRequestImageBytes',
      'requestImageBudgetCount', 'requestImageMaxDimension', 'requestImagePixelBudget', 'requestImageMaxBytes', 'catalogTtlMs',
    ])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new LlmError(`OpenAI-compatible config field "${key}" is not editable`, 'INVALID_CONFIG')
    }
    return value as OpenAICompatibleInstanceConfig
  }

  function storedInstance(config: ResolvedInstanceConfig): OpenAICompatibleInstanceConfig {
    return {
      displayName: config.displayName,
      enabled: config.enabled,
      provider: config.provider,
      baseURL: config.baseURL,
      protocol: config.protocol,
      ...config.models === undefined ? {} : { models: config.models },
      ...config.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv },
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
      ...config.catalogTtlMs === undefined ? {} : { catalogTtlMs: config.catalogTtlMs },
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      maxRequestImages: config.maxRequestImages,
      imageOffloadCountQuantum: config.imageOffloadCountQuantum,
      maxRequestImageBytes: config.maxRequestImageBytes,
      requestImageBudgetCount: config.requestImageBudgetCount,
      ...config.requestImageMaxDimension === undefined ? {} : { requestImageMaxDimension: config.requestImageMaxDimension },
      requestImagePixelBudget: config.requestImagePixelBudget,
      requestImageMaxBytes: config.requestImageMaxBytes,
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
      familyId: OPENAI_COMPATIBLE_FAMILY_ID,
      provider: config.provider,
      displayName: config.displayName,
      enabled: config.enabled,
      active,
      settingsNs: OPENAI_COMPATIBLE_SETTINGS_NAMESPACE,
      settingsPath: ['instances', id],
      credential: config.apiKeyEnv === undefined ? 'not-required' : configured ? 'configured' : 'missing',
    }
  }

  function catalogSource(
    provider: CompanionProviderRouteId,
    identity: string,
    client: ProfileClient,
  ): CompanionProviderCatalogSource<OpenAICompatibleCatalog> {
    return {
      provider,
      identity,
      load: async signal => {
        const catalog = decodeOpenAICompatibleCatalog(await client.models(signal))
        return { ...catalog, fetchedAt: catalog.fetchedAt ?? Date.now() }
      },
      decode: decodeOpenAICompatibleCatalog,
      project: (catalog) => {
        const projected = projectOpenAICompatibleCatalog(catalog)
        return { ...projected, provider: CompanionProviderId(provider) }
      },
    }
  }

  function validateConfig(config: {
    readonly instances: Readonly<Record<string, VolatileSnapshot<OpenAICompatibleInstanceConfig>>>
    readonly retiredInstanceIds: readonly string[]
  }): void {
    const retired = new Set(config.retiredInstanceIds)
    if (retired.size !== config.retiredInstanceIds.length) {
      throw new LlmError('OpenAI-compatible retired instance ids must be unique', 'INVALID_CONFIG')
    }
    const routes = new Set<string>()
    for (const [id, value] of Object.entries(config.instances)) {
      if (retired.has(id)) throw new LlmError(`OpenAI-compatible instance ${id} is retired`, 'INVALID_CONFIG')
      const resolved = resolveInstance(id, value)
      if (routes.has(resolved.provider)) throw new LlmError(`OpenAI-compatible route ${resolved.provider} is duplicated`, 'INVALID_CONFIG')
      routes.add(resolved.provider)
    }
  }

  function resolveInstance(id: string, config: VolatileSnapshot<OpenAICompatibleInstanceConfig>): ResolvedInstanceConfig {
    const allowed = new Set(['displayName','enabled','provider','baseURL','apiKeyEnv','protocol','models','retryPolicy','catalogTtlMs','streamIdleTimeoutMs','maxRequestImages','imageOffloadCountQuantum','maxRequestImageBytes','requestImageBudgetCount','requestImageMaxDimension','requestImagePixelBudget','requestImageMaxBytes'])
    if (Object.keys(config).some(key => !allowed.has(key))) throw new LlmError('Unknown endpoint instance field', 'INVALID_CONFIG')
    if (config.provider !== undefined && typeof config.provider !== 'string') throw new LlmError('Invalid route identity', 'INVALID_CONFIG')
    if (id.length === 0) throw new LlmError('OpenAI-compatible instance id must be non-empty', 'INVALID_CONFIG')
    const positive = (value: number | undefined, fallback: number, field: string): number => {
      const result = value ?? fallback
      if (!Number.isSafeInteger(result) || result <= 0) throw new LlmError(`OpenAI-compatible ${field} must be a positive safe integer`, 'INVALID_CONFIG')
      return result
    }
    const provider = CompanionProviderId(config.provider ?? routeId(id))
    if (provider !== routeId(id)) throw new LlmError('Endpoint route must match its instance identity', 'INVALID_CONFIG')
    const apiKeyEnv = config.apiKeyEnv
    if (provider.length === 0 || (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || apiKeyEnv.length === 0))) {
      throw new LlmError(`OpenAI-compatible instance ${id} needs stable provider and credential references`, 'INVALID_CONFIG')
    }
    if ((config.protocol ?? profile.defaultProtocol) !== 'openai-completions' && (config.protocol ?? profile.defaultProtocol) !== 'openai-responses') throw new LlmError('Select an explicit OpenAI protocol', 'INVALID_CONFIG')
    if (profile.allowedProtocols !== undefined && !profile.allowedProtocols.includes((config.protocol ?? profile.defaultProtocol)!)) throw new LlmError('Protocol is not supported by this provider family', 'INVALID_CONFIG')
    if (config.enabled !== undefined && typeof config.enabled !== 'boolean') throw new LlmError('enabled must be boolean', 'INVALID_CONFIG')
    if (config.displayName !== undefined && typeof config.displayName !== 'string') throw new LlmError('Invalid display name', 'INVALID_CONFIG')
    const displayName = config.displayName?.trim() ?? profile.displayName
    if (displayName.length === 0 || displayName.length > 200) throw new LlmError(`OpenAI-compatible instance ${id} needs a display name`, 'INVALID_CONFIG')
    const maxRequestImages = positive(config.maxRequestImages, 50, 'maxRequestImages')
    const imageOffloadCountQuantum = positive(config.imageOffloadCountQuantum, Math.min(10, maxRequestImages), 'imageOffloadCountQuantum')
    if (imageOffloadCountQuantum > maxRequestImages) throw new LlmError('imageOffloadCountQuantum must not exceed maxRequestImages', 'INVALID_CONFIG')
    const maxRequestImageBytes = positive(config.maxRequestImageBytes, 20 * 1024 * 1024, 'maxRequestImageBytes')
    const requestImageBudgetCount = positive(config.requestImageBudgetCount, 20, 'requestImageBudgetCount')
    if (requestImageBudgetCount > Math.floor(maxRequestImageBytes / 4)) {
      throw new LlmError('maxRequestImageBytes must allow four base64 bytes per requestImageBudgetCount', 'INVALID_CONFIG')
    }
    return {
      displayName,
      enabled: config.enabled ?? false,
      provider,
      baseURL: normalizeApiRoot(config.baseURL ?? profile.defaultBaseURL ?? ''),
      protocol: (config.protocol ?? profile.defaultProtocol)!,
      models: !allowModelOverrides || config.models === undefined || (Array.isArray(config.models) && config.models.length === 0) ? undefined : decodeExplicitModels(config.models),
      apiKeyEnv: apiKeyEnv === undefined ? undefined : credentialRef(apiKeyEnv),
      retryPolicy: resolveRetryPolicy(detachRetryPolicy(config.retryPolicy), `provider-openai-compatible ${id} retryPolicy`),
      catalogTtlMs: config.catalogTtlMs === undefined && profile.defaultCatalogTtlMs === undefined ? undefined : positive(config.catalogTtlMs, profile.defaultCatalogTtlMs ?? 3600000, 'catalogTtlMs'),
      streamIdleTimeoutMs: positive(config.streamIdleTimeoutMs, 300_000, 'streamIdleTimeoutMs'),
      maxRequestImages,
      imageOffloadCountQuantum,
      maxRequestImageBytes,
      requestImageBudgetCount,
      ...config.requestImageMaxDimension === undefined ? {} : {
        requestImageMaxDimension: positive(config.requestImageMaxDimension, 1, 'requestImageMaxDimension'),
      },
      requestImagePixelBudget: positive(config.requestImagePixelBudget, 2048 * 2048, 'requestImagePixelBudget'),
      requestImageMaxBytes: positive(config.requestImageMaxBytes, 1024 * 1024, 'requestImageMaxBytes'),
    }
  }

  function detachRetryPolicy(
    value: VolatileSnapshot<RetryPolicyConfig> | undefined,
  ): RetryPolicyConfig | undefined {
    if (value === undefined) return undefined
    if (value.mode !== 'normal' && value.mode !== 'always') throw new LlmError('Invalid retry policy mode', 'INVALID_CONFIG')
    resolveRetryPolicy(value as RetryPolicyConfig, 'OpenAI-compatible retry policy')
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
    return ref.startsWith(credentialPrefix)
  }

  function routeId(instanceId: string): string {
    return CompanionProviderId(`${profile.id}-${instanceId}`)
  }

  function normalizeApiRoot(value: string): string {
    let url: URL
    try { url = new URL(value) } catch (error) {
      throw new LlmError('OpenAI-compatible baseURL must be an absolute HTTP or HTTPS URL', 'INVALID_CONFIG')
    }
    if (typeof value !== 'string') throw new LlmError('baseURL is required', 'INVALID_CONFIG')
    if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '') {
      throw new LlmError('OpenAI-compatible baseURL must be an HTTP or HTTPS origin/path without credentials, query, or fragment', 'INVALID_CONFIG')
    }
    return url.toString().replace(/\/$/u, '')
  }

  function sourceIdentity(config: ResolvedInstanceConfig, apiKey: string): string {
    // A restored last-known-good catalog is valid only for this exact catalog policy.
    // Explicit models have already been decoded into deterministic, validated field order.
    return createHash('sha256').update(profile.id === 'tensorx' ? 'tensorx-catalog-v4\0' : 'openai-profiles-catalog-v3\0')
      .update(JSON.stringify({ profile: profile.id, baseURL: config.baseURL,
        protocol: config.protocol, models: config.models ?? null }))
      .update('\0').update(apiKey).digest('hex')
  }

  return { name: `dsh-companion/provider-${profile.id}`, Config: ProfileConfig, inject, apply }
}

const custom = createProfilePlugin({
  id: OPENAI_COMPATIBLE_PROVIDER,
  displayName: 'Custom OpenAI-compatible',
  settingsNamespace: OPENAI_COMPATIBLE_SETTINGS_NAMESPACE,
})
export const apply = custom.apply
