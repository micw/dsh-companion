/** Cordis plugin wiring OpenRouter provider instances, credentials, catalogs, accounts, and routes. */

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
import { projectOpenRouterAccount } from './account.js'
import { OpenRouterAdapter } from './adapter.js'
import {
  DEFAULT_OPENROUTER_API_BASE_URL,
  OPENROUTER_PROVIDER,
  OpenRouterCatalogGeneration,
  decodeOpenRouterCatalog,
  projectOpenRouterCatalog,
} from './catalog.js'
import type { OpenRouterCatalog } from './catalog.js'
import { OpenRouterClient } from './client.js'

/** DSH Settings namespace owned by this provider family. */
export const OPENROUTER_SETTINGS_NAMESPACE = 'dsh-companion-provider-openrouter'
/** Legacy credential reference retained only for explicit manual migration. */
export const DEFAULT_OPENROUTER_API_KEY_REF = 'OPENROUTER_API_KEY'
/** Installed OpenRouter family identity. */
export const OPENROUTER_FAMILY_ID = LlmProviderFamilyId(OPENROUTER_PROVIDER)

/** One stored OpenRouter provider instance. */
export interface OpenRouterInstanceConfig {
  /** Editable display name; route and instance identities remain unchanged. */
  displayName?: string
  /** Whether this instance publishes its DSH route. */
  enabled?: boolean
  /** Stable route identity; written once and retained across edits. */
  provider?: string
  /** OpenRouter-compatible API root. */
  baseURL?: string
  /** DSH credential reference holding the API key. */
  apiKeyEnv?: string
  /** Provider-owned retry policy captured with route registration. */
  retryPolicy?: RetryPolicyConfig
  /** Maximum idle interval while one streamed read is outstanding. */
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

/** User-configurable OpenRouter family state. */
export interface Config {
  /** Configured instances by opaque DSH-owned identity. */
  instances: Volatile<Record<string, OpenRouterInstanceConfig>>
  /** Retired identities that may never be rebound to another route. */
  retiredInstanceIds: Volatile<string[]>
}

const InstanceConfig: z<OpenRouterInstanceConfig> = z.object({
  displayName: z.string().default('OpenRouter'),
  enabled: z.boolean().default(false),
  provider: z.string(),
  baseURL: z.string().default(DEFAULT_OPENROUTER_API_BASE_URL),
  apiKeyEnv: z.string().role('credential-ref'),
  retryPolicy: RetryPolicySchema,
  streamIdleTimeoutMs: z.number().step(1).min(1).default(300_000),
  maxRequestImages: z.number().step(1).min(1).default(50),
  imageOffloadCountQuantum: z.number().step(1).min(1),
  maxRequestImageBytes: z.number().step(1).min(1).default(20 * 1024 * 1024),
  requestImageBudgetCount: z.number().step(1).min(1).default(20),
  requestImageMaxDimension: z.number().step(1).min(1),
  requestImagePixelBudget: z.number().step(1).min(1).default(2048 * 2048),
  requestImageMaxBytes: z.number().step(1).min(1).default(1024 * 1024),
})

/** Runtime schema for OpenRouter family settings. */
export const Config = z.object({
  instances: z.dict(InstanceConfig).default({}).volatile(),
  retiredInstanceIds: z.array(z.string()).default([]).volatile(),
})

/** Cordis plugin identity. */
export const name = 'dsh-companion/provider-openrouter'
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
  readonly streamIdleTimeoutMs: number
  readonly maxRequestImages: number
  readonly imageOffloadCountQuantum: number
  readonly maxRequestImageBytes: number
  readonly requestImageBudgetCount: number
  readonly requestImageMaxDimension?: number
  readonly requestImagePixelBudget: number
  readonly requestImageMaxBytes: number
}

/** Register the settings-driven OpenRouter provider family. */
export function apply(ctx: Context, config: Config): () => Promise<void> {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const runtimes = new Map<string, OpenRouterInstanceRuntime>()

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
      if (runtime === undefined) runtimes.set(id, new OpenRouterInstanceRuntime(ctx, resolved))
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
    id: OPENROUTER_FAMILY_ID,
    displayName: 'OpenRouter',
    maxInstances: null,
    settingsNs: OPENROUTER_SETTINGS_NAMESPACE,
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

class OpenRouterInstanceRuntime {
  private config: ResolvedInstanceConfig
  private adapterRegistration: AdapterRegistrationHandle | undefined
  private catalogRegistration: CompanionProviderCatalogRegistration<OpenRouterCatalog> | undefined
  private accountRegistration: CompanionProviderAccountRegistration | undefined
  private sourceIdentityValue: string | undefined
  private cachedGeneration: {
    readonly epoch: number
    readonly identity: string
    readonly generation: number
    readonly payload: OpenRouterCatalog
    readonly baseURL: string
    readonly value: OpenRouterCatalogGeneration
  } | undefined
  private generationQueue: Promise<void> = Promise.resolve()
  private epoch = 0
  private disposed = false
  private readonly adapter: OpenRouterAdapter

  constructor(private readonly ctx: Context, config: ResolvedInstanceConfig) {
    this.config = config
    this.adapter = new OpenRouterAdapter({
      provider: config.provider,
      displayName: () => this.config.displayName,
      generation: signal => this.queueGeneration(signal),
      apiKey: async () => (await this.resolveClient()).apiKey,
      retryPolicy: () => this.config.retryPolicy,
      limits: () => this.config,
      resolveAttachments: () => this.ctx.get('attachments'),
      modelEnabled: (provider, model) => this.ctx.companionModelPolicy.isEnabled(provider, model, OPENROUTER_PROVIDER),
    })
    this.warm()
  }

  update(config: ResolvedInstanceConfig): void {
    if (config.provider !== this.config.provider) {
      throw new LlmError('OpenRouter instance route identity cannot change', 'INVALID_CONFIG')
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
        this.ctx.logger.warn(`OpenRouter provider refresh failed: ${safeMessage(error)}`)
      },
    )
  }

  private queueGeneration<T extends AbortSignal | undefined>(signal: T): Promise<OpenRouterCatalogGeneration> {
    let result: OpenRouterCatalogGeneration | undefined
    const operation = this.generationQueue.then(async () => {
      if (this.disposed) throw new LlmError('OpenRouter provider was disposed', 'NO_ADAPTER')
      result = await this.resolveGeneration(signal)
    })
    this.generationQueue = operation.then(() => undefined, () => undefined)
    return operation.then(() => {
      if (result === undefined) throw new Error('OpenRouter generation did not resolve')
      return result
    })
  }

  private async resolveClient(): Promise<{ readonly apiKey: string; readonly client: OpenRouterClient; readonly identity: string }> {
    const config = this.config
    if (!config.enabled) throw new LlmError('OpenRouter provider is disabled', 'NO_ADAPTER')
    const credential = await this.ctx.credentials.resolve(config.apiKeyEnv)
    if (credential === undefined) {
      throw new LlmError(`OpenRouter has no credential for ${config.apiKeyEnv}`, 'MISSING_CREDENTIAL')
    }
    const apiKey = requireProviderApiKey(credential.value, 'provider-openrouter', config.apiKeyEnv)
    return {
      apiKey,
      client: new OpenRouterClient({ baseURL: config.baseURL, apiKey }),
      identity: sourceIdentity(config.baseURL, apiKey),
    }
  }

  private async resolveGeneration(signal?: AbortSignal): Promise<OpenRouterCatalogGeneration> {
    while (true) {
      signal?.throwIfAborted()
      if (this.disposed) throw new LlmError('OpenRouter provider was disposed', 'NO_ADAPTER')
      const epoch = this.epoch
      const config = this.config
      // Resolve current credentials for every operation, including cache hits. The
      // cache owns only immutable metadata, never an API key or credential result.
      const { client, identity } = await this.resolveClient()
      signal?.throwIfAborted()
      if (epoch !== this.epoch) continue
      this.ensureSources(identity, client)
      const registration = this.catalogRegistration
      let catalog = registration?.current()
      if (catalog === undefined) {
        await this.ctx.companionProviderCatalog.refresh(config.provider)
        signal?.throwIfAborted()
        if (epoch !== this.epoch) continue
        catalog = registration?.current()
      }
      if (catalog === undefined) throw new LlmError('OpenRouter catalog refresh produced no generation', 'INVALID_CATALOG')
      const cached = this.cachedGeneration
      // current() returns a fresh wrapper; use the durable generation and payload,
      // scoped to this source/epoch, rather than that wrapper's object identity.
      if (cached !== undefined && cached.epoch === epoch && cached.identity === identity
        && cached.generation === catalog.generation && cached.payload === catalog.payload
        && cached.baseURL === config.baseURL) return cached.value
      const value = new OpenRouterCatalogGeneration(catalog.payload, config.provider, config.baseURL)
      this.cachedGeneration = {
        epoch, identity, generation: catalog.generation, payload: catalog.payload, baseURL: config.baseURL, value,
      }
      return value
    }
  }

  private ensureSources(identity: string, client: OpenRouterClient): void {
    if (this.sourceIdentityValue === identity) return
    this.cachedGeneration = undefined
    const catalog = catalogSource(this.config.provider, identity, client)
    const account = accountSource(this.config.provider, identity, client)
    if (this.catalogRegistration === undefined) this.catalogRegistration = this.ctx.companionProviderCatalog.register(catalog)
    else this.catalogRegistration.replace(catalog)
    if (this.accountRegistration === undefined) this.accountRegistration = this.ctx.companionProviderAccounts.register(account)
    else this.accountRegistration.replace(account)
    this.sourceIdentityValue = identity
  }

  private disposeSources(): void {
    this.cachedGeneration = undefined
    this.catalogRegistration?.cancelRefresh()
    this.accountRegistration?.cancelRefresh()
    this.catalogRegistration?.()
    this.accountRegistration?.()
    this.catalogRegistration = undefined
    this.accountRegistration = undefined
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
  if (save.create && retired.has(id)) throw new LlmError('OpenRouter instance identity was retired', 'INVALID_CONFIG')
  const previous = instances[id]
  const input = decodeDraft(save.draft.config)
  const previousResolved = previous === undefined ? undefined : resolveInstance(id, previous)
  const provider = previousResolved?.provider ?? routeId(id)
  const displayName = save.draft.displayName
  let nextRef = previousResolved?.apiKeyEnv
  let stagedRef: CredentialRef | undefined
  let apiKey: string
  if (save.draft.credential?.kind === 'replace') {
    apiKey = requireProviderApiKey(save.draft.credential.value, 'provider-openrouter', 'submitted credential')
    const generation = randomUUID().replaceAll('-', '_')
    stagedRef = credentialRef(`DSH_COMPANION_OPENROUTER_${id.replace(/[^A-Za-z0-9]/gu, '_')}_${generation}`)
    nextRef = stagedRef
  } else {
    if (save.draft.credential?.kind === 'remove') {
      throw new LlmError('OpenRouter requires a credential; replace it instead of removing it', 'MISSING_CREDENTIAL')
    }
    if (nextRef === undefined) throw new LlmError('A new OpenRouter instance requires a credential', 'MISSING_CREDENTIAL')
    const resolved = await ctx.credentials.resolve(nextRef)
    if (resolved === undefined) throw new LlmError('The OpenRouter credential is not configured', 'MISSING_CREDENTIAL')
    apiKey = requireProviderApiKey(resolved.value, 'provider-openrouter', nextRef)
  }
  const candidate = resolveInstance(id, {
    ...previous,
    ...input,
    displayName,
    enabled: save.draft.enabled,
    provider,
    apiKeyEnv: nextRef,
  })
  const client = new OpenRouterClient({ baseURL: candidate.baseURL, apiKey })
  const catalog = decodeOpenRouterCatalog(await client.models(signal))
  if (catalog.data.length === 0) throw new LlmError('OpenRouter returned an empty model catalog', 'INVALID_CATALOG')
  await client.keyStatus(signal)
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
  if (previous === undefined) throw new LlmError('OpenRouter instance does not exist', 'NO_PROVIDER_INSTANCE')
  const resolved = resolveInstance(instanceId, previous)
  delete instances[instanceId]
  const retired = new Set(config.retiredInstanceIds.get())
  retired.add(instanceId)
  await replaceConfig(ctx, instances, [...retired])
  if (ownsCredential(resolved.apiKeyEnv)) await ctx.credentials.unset(resolved.apiKeyEnv)
}

async function replaceConfig(
  ctx: Context,
  instances: Readonly<Record<string, VolatileSnapshot<OpenRouterInstanceConfig>>>,
  retiredInstanceIds: string[],
): Promise<void> {
  const entry = ctx.fiber.entry ?? ctx.configEditor.entries().find(candidate => candidate.fiber === ctx.fiber)
  if (entry === undefined) throw new LlmError('OpenRouter configuration entry is unavailable', 'INVALID_CONFIG')
  await ctx.configEditor.edit(entry, current => ({ ...current, instances, retiredInstanceIds }))
}

function decodeDraft(value: Readonly<Record<string, unknown>>): OpenRouterInstanceConfig {
  const allowed = new Set([
    'baseURL', 'retryPolicy', 'streamIdleTimeoutMs', 'maxRequestImages', 'imageOffloadCountQuantum', 'maxRequestImageBytes',
    'requestImageBudgetCount', 'requestImageMaxDimension', 'requestImagePixelBudget', 'requestImageMaxBytes',
  ])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new LlmError(`OpenRouter config field "${key}" is not editable`, 'INVALID_CONFIG')
  }
  return value as OpenRouterInstanceConfig
}

function storedInstance(config: ResolvedInstanceConfig): OpenRouterInstanceConfig {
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
    familyId: OPENROUTER_FAMILY_ID,
    provider: config.provider,
    displayName: config.displayName,
    enabled: config.enabled,
    active,
    settingsNs: OPENROUTER_SETTINGS_NAMESPACE,
    settingsPath: ['instances', id],
    credential: configured ? 'configured' : 'missing',
  }
}

function catalogSource(
  provider: CompanionProviderRouteId,
  identity: string,
  client: OpenRouterClient,
): CompanionProviderCatalogSource<OpenRouterCatalog> {
  return {
    provider,
    identity,
    load: signal => client.models(signal),
    decode: decodeOpenRouterCatalog,
    project: (catalog) => {
      const projected = projectOpenRouterCatalog(catalog)
      return { ...projected, provider: CompanionProviderId(provider) }
    },
  }
}

function accountSource(
  provider: CompanionProviderRouteId,
  identity: string,
  client: OpenRouterClient,
): CompanionProviderAccountSource {
  return {
    provider,
    identity,
    refresh: async signal => ({
      ...projectOpenRouterAccount(await client.keyStatus(signal)),
      provider,
    }),
  }
}

function validateConfig(config: {
  readonly instances: Readonly<Record<string, VolatileSnapshot<OpenRouterInstanceConfig>>>
  readonly retiredInstanceIds: readonly string[]
}): void {
  const retired = new Set(config.retiredInstanceIds)
  if (retired.size !== config.retiredInstanceIds.length) {
    throw new LlmError('OpenRouter retired instance ids must be unique', 'INVALID_CONFIG')
  }
  const routes = new Set<string>()
  for (const [id, value] of Object.entries(config.instances)) {
    if (retired.has(id)) throw new LlmError(`OpenRouter instance ${id} is retired`, 'INVALID_CONFIG')
    const resolved = resolveInstance(id, value)
    if (routes.has(resolved.provider)) throw new LlmError(`OpenRouter route ${resolved.provider} is duplicated`, 'INVALID_CONFIG')
    routes.add(resolved.provider)
  }
}

function resolveInstance(id: string, config: VolatileSnapshot<OpenRouterInstanceConfig>): ResolvedInstanceConfig {
  if (id.length === 0) throw new LlmError('OpenRouter instance id must be non-empty', 'INVALID_CONFIG')
  const positive = (value: number | undefined, fallback: number, field: string): number => {
    const result = value ?? fallback
    if (!Number.isSafeInteger(result) || result <= 0) throw new LlmError(`OpenRouter ${field} must be a positive safe integer`, 'INVALID_CONFIG')
    return result
  }
  const provider = CompanionProviderId(config.provider ?? routeId(id))
  const apiKeyEnv = config.apiKeyEnv
  if (provider.length === 0 || apiKeyEnv === undefined || apiKeyEnv.length === 0) {
    throw new LlmError(`OpenRouter instance ${id} needs stable provider and credential references`, 'INVALID_CONFIG')
  }
  const displayName = config.displayName?.trim() ?? 'OpenRouter'
  if (displayName.length === 0) throw new LlmError(`OpenRouter instance ${id} needs a display name`, 'INVALID_CONFIG')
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
    baseURL: normalizeApiRoot(config.baseURL ?? DEFAULT_OPENROUTER_API_BASE_URL),
    apiKeyEnv: credentialRef(apiKeyEnv),
    retryPolicy: resolveRetryPolicy(detachRetryPolicy(config.retryPolicy), `provider-openrouter ${id} retryPolicy`),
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
  return ref.startsWith('DSH_COMPANION_OPENROUTER_')
}

function routeId(instanceId: string): string {
  return CompanionProviderId(`openrouter-${instanceId}`)
}

function normalizeApiRoot(value: string): string {
  let url: URL
  try { url = new URL(value) } catch (error) {
    throw new LlmError('OpenRouter baseURL must be an absolute HTTP or HTTPS URL', 'INVALID_CONFIG', { cause: error })
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '') {
    throw new LlmError('OpenRouter baseURL must be an HTTP or HTTPS origin/path without credentials, query, or fragment', 'INVALID_CONFIG')
  }
  return url.toString().replace(/\/$/u, '')
}

function sourceIdentity(baseURL: string, apiKey: string): string {
  return createHash('sha256').update('openrouter-source-v1\0').update(baseURL).update('\0').update(apiKey).digest('hex')
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
