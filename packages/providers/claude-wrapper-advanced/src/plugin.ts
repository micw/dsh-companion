/** Cordis plugin wiring Claude Wrapper Advanced provider instances, credentials, catalogs, accounts, and routes. */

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
import { ClaudeAccountProjection } from './account.js'
import { ClaudeWrapperAdvancedAdapter } from './adapter.js'
import { CLAUDE_WRAPPER_ADVANCED_PROVIDER, ClaudeCatalogGeneration, decodeClaudeCatalogPayload, projectCompanionCatalog } from './catalog.js'
import { ClaudeWireClient, normalizeServiceRoot } from './wire/client.js'
import type { ClaudeWireCatalog } from './wire/types.js'
import type { ClaudeAdapterGeneration } from './adapter.js'

/** DSH Settings namespace owned by this provider family. */
export const CLAUDE_WRAPPER_ADVANCED_SETTINGS_NAMESPACE = 'dsh-companion-provider-claude-wrapper-advanced'
/** Conventional credential reference available for explicit external configuration. */
export const DEFAULT_CLAUDE_WRAPPER_ADVANCED_API_KEY_REF = 'CLAUDE_WRAPPER_ADVANCED_API_KEY'
/** Installed Claude Wrapper Advanced family identity. */
export const CLAUDE_WRAPPER_ADVANCED_FAMILY_ID = LlmProviderFamilyId(CLAUDE_WRAPPER_ADVANCED_PROVIDER)

/** One stored Claude Wrapper Advanced provider instance. */
export interface ClaudeWrapperAdvancedInstanceConfig {
  /** Editable display name; route and instance identities remain unchanged. */
  displayName?: string
  /** Whether this instance publishes its DSH route. */
  enabled?: boolean
  /** Stable route identity; written once and retained across edits. */
  provider?: string
  /** Claude Wrapper Advanced-compatible API root. */
  baseURL?: string
  /** DSH credential reference holding the API key. */
  apiKeyEnv?: string
  /** Provider-owned retry policy captured with route registration. */
  retryPolicy?: RetryPolicyConfig
}

/** User-configurable Claude Wrapper Advanced family state. */
export interface Config {
  /** Configured instances by opaque DSH-owned identity. */
  instances: Volatile<Record<string, ClaudeWrapperAdvancedInstanceConfig>>
  /** Retired identities that may never be rebound to another route. */
  retiredInstanceIds: Volatile<string[]>
}

const InstanceConfig: z<ClaudeWrapperAdvancedInstanceConfig> = z.object({
  displayName: z.string().default('Claude Wrapper Advanced'),
  enabled: z.boolean().default(false),
  provider: z.string(),
  baseURL: z.string(),
  apiKeyEnv: z.string().role('credential-ref'),
  retryPolicy: RetryPolicySchema,
})

/** Runtime schema for Claude Wrapper Advanced family settings. */
export const Config = z.object({
  instances: z.dict(InstanceConfig).default({}).volatile(),
  retiredInstanceIds: z.array(z.string()).default([]).volatile(),
})

/** Cordis plugin identity. */
export const name = 'dsh-companion/provider-claude-wrapper-advanced'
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

/** Register the settings-driven Claude Wrapper Advanced provider family. */
export function apply(ctx: Context, config: Config): () => Promise<void> {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const runtimes = new Map<string, ClaudeWrapperAdvancedInstanceRuntime>()
  const drains = new Set<Promise<void>>()

  const reconcile = (): void => {
    const configured = config.instances.get()
    validateConfig({ instances: configured, retiredInstanceIds: config.retiredInstanceIds.get() })
    for (const [id, runtime] of runtimes) {
      if (configured[id] !== undefined) runtime.assertRoute(resolveInstance(id, configured[id]).provider)
    }
    for (const [id, runtime] of runtimes) {
      if (configured[id] !== undefined) continue
      const drain = runtime.dispose()
      drains.add(drain)
      void drain.finally(() => drains.delete(drain))
      runtimes.delete(id)
    }
    for (const [id, value] of Object.entries(configured)) {
      const resolved = resolveInstance(id, value)
      const runtime = runtimes.get(id)
      if (runtime === undefined) runtimes.set(id, new ClaudeWrapperAdvancedInstanceRuntime(ctx, resolved))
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
    id: CLAUDE_WRAPPER_ADVANCED_FAMILY_ID,
    displayName: 'Claude Wrapper Advanced',
    maxInstances: null,
    settingsNs: CLAUDE_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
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
    await Promise.all([...disposing, ...drains])
  }
}

class ClaudeWrapperAdvancedInstanceRuntime {
  private config: ResolvedInstanceConfig
  private adapterRegistration: AdapterRegistrationHandle | undefined
  private catalogRegistration: CompanionProviderCatalogRegistration<ClaudeWireCatalog> | undefined
  private accountRegistration: CompanionProviderAccountRegistration | undefined
  private sourceIdentityValue: string | undefined
  private generationQueue: Promise<void> = Promise.resolve()
  private epoch = 0
  private disposed = false
  private readonly adapter: ClaudeWrapperAdvancedAdapter
  private accountProjection: ClaudeAccountProjection | undefined

  constructor(private readonly ctx: Context, config: ResolvedInstanceConfig) {
    this.config = config
    this.adapter = new ClaudeWrapperAdvancedAdapter({
      provider: config.provider,
      displayName: () => this.config.displayName,
      generation: signal => this.queueGeneration(signal),
      retryPolicy: () => this.config.retryPolicy,
      imageUrl: async (ref, signal) => {
        const attachments = this.ctx.get('attachments')
        if (attachments === undefined) throw new LlmError('Claude image input requires attachments', 'UNSUPPORTED_CONTENT')
        const image = await attachments.readImage(ref, signal)
        return `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      },
      onQuota: (usage, groups, generation) => {
        if (generation !== `${this.sourceIdentityValue}:${this.epoch}` || this.accountProjection === undefined) return
        this.accountRegistration?.publish(this.accountProjection.acceptTurn(usage, groups))
      },
      onLimitStatus: generation => {
        if (generation === `${this.sourceIdentityValue}:${this.epoch}`) void this.ctx.companionProviderAccounts.refresh(this.config.provider).catch(() => {})
      },
      modelEnabled: (provider, model) => this.ctx.companionModelPolicy.isEnabled(provider, model, CLAUDE_WRAPPER_ADVANCED_PROVIDER),
    })
    this.warm()
  }

  assertRoute(provider: string): void {
    if (provider !== this.config.provider) throw new LlmError('Claude Wrapper Advanced instance route identity cannot change', 'INVALID_CONFIG')
  }

  update(config: ResolvedInstanceConfig): void {
    if (config.provider !== this.config.provider) {
      throw new LlmError('Claude Wrapper Advanced instance route identity cannot change', 'INVALID_CONFIG')
    }
    if (JSON.stringify(config) === JSON.stringify(this.config)) return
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
        this.ctx.logger.warn('Claude Wrapper Advanced provider refresh failed')
      },
    )
  }

  private queueGeneration<T extends AbortSignal | undefined>(signal: T): Promise<ClaudeAdapterGeneration> {
    let result: ClaudeAdapterGeneration | undefined
    const operation = this.generationQueue.then(async () => {
      if (this.disposed) throw new LlmError('Claude Wrapper Advanced provider was disposed', 'NO_ADAPTER')
      result = await this.resolveGeneration(signal)
    })
    this.generationQueue = operation.then(() => undefined, () => undefined)
    return operation.then(() => {
      if (result === undefined) throw new Error('Claude Wrapper Advanced generation did not resolve')
      return result
    })
  }

  private async resolveClient(): Promise<{ readonly apiKey: string; readonly client: ClaudeWireClient; readonly identity: string }> {
    const config = this.config
    if (!config.enabled) throw new LlmError('Claude Wrapper Advanced provider is disabled', 'NO_ADAPTER')
    const credential = await this.ctx.credentials.resolve(config.apiKeyEnv)
    if (credential === undefined) {
      throw new LlmError(`Claude Wrapper Advanced has no credential for ${config.apiKeyEnv}`, 'MISSING_CREDENTIAL')
    }
    const apiKey = requireProviderApiKey(credential.value, 'provider-claude-wrapper-advanced', config.apiKeyEnv)
    return {
      apiKey,
      client: new ClaudeWireClient({ baseURL: config.baseURL, apiKey }),
      identity: `${config.provider}:${sourceIdentity(config.baseURL, apiKey)}`,
    }
  }

  private async resolveGeneration(signal?: AbortSignal): Promise<ClaudeAdapterGeneration> {
    signal?.throwIfAborted()
    const epoch = this.epoch
    const config = this.config
    const { client, identity } = await this.resolveClient()
    if (this.disposed || epoch !== this.epoch) throw new LlmError('Claude generation superseded', 'NO_ADAPTER')
    signal?.throwIfAborted()
    this.ensureSources(identity, client)
    let catalog = this.catalogRegistration?.current()
    if (catalog === undefined) {
      await this.ctx.companionProviderCatalog.refresh(this.config.provider)
      catalog = this.catalogRegistration?.current()
    }
    if (catalog === undefined) throw new LlmError('Claude Wrapper Advanced catalog refresh produced no generation', 'INVALID_CATALOG')
    if (this.disposed || epoch !== this.epoch) throw new LlmError('Claude generation superseded', 'NO_ADAPTER')
    return { client, catalog: new ClaudeCatalogGeneration(catalog.payload, config.provider), identity: `${identity}:${epoch}` }
  }

  private ensureSources(identity: string, client: ClaudeWireClient): void {
    if (this.sourceIdentityValue === identity) return
    const catalog = catalogSource(this.config.provider, identity, client)
    this.accountProjection = new ClaudeAccountProjection(this.config.provider)
    const account = accountSource(this.config.provider, identity, client, this.accountProjection)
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
    this.sourceIdentityValue = undefined
    this.accountProjection = undefined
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
  if (save.create && retired.has(id)) throw new LlmError('Claude Wrapper Advanced instance identity was retired', 'INVALID_CONFIG')
  const previous = instances[id]
  const input = decodeDraft(save.draft.config)
  const previousResolved = previous === undefined ? undefined : resolveInstance(id, previous)
  const provider = previousResolved?.provider ?? routeId(id)
  const displayName = save.draft.displayName
  let nextRef = previousResolved?.apiKeyEnv
  let stagedRef: CredentialRef | undefined
  let apiKey: string
  if (save.draft.credential?.kind === 'replace') {
    apiKey = requireProviderApiKey(save.draft.credential.value, 'provider-claude-wrapper-advanced', 'submitted credential')
    const generation = randomUUID().replaceAll('-', '_')
    stagedRef = credentialRef(`DSH_COMPANION_CLAUDE_WRAPPER_ADVANCED_${id.replace(/[^A-Za-z0-9]/gu, '_')}_${generation}`)
    nextRef = stagedRef
  } else {
    if (save.draft.credential?.kind === 'remove') {
      throw new LlmError('Claude Wrapper Advanced requires a credential; replace it instead of removing it', 'MISSING_CREDENTIAL')
    }
    if (nextRef === undefined) throw new LlmError('A new Claude Wrapper Advanced instance requires a credential', 'MISSING_CREDENTIAL')
    const resolved = await ctx.credentials.resolve(nextRef)
    if (resolved === undefined) throw new LlmError('The Claude Wrapper Advanced credential is not configured', 'MISSING_CREDENTIAL')
    apiKey = requireProviderApiKey(resolved.value, 'provider-claude-wrapper-advanced', nextRef)
  }
  const candidate = resolveInstance(id, {
    ...previous,
    ...input,
    displayName,
    enabled: save.draft.enabled,
    provider,
    apiKeyEnv: nextRef,
  })
  const client = new ClaudeWireClient({ baseURL: candidate.baseURL, apiKey })
  await client.info(signal)
  const catalog = decodeClaudeCatalogPayload(await client.models(signal))
  if (catalog.models.length === 0) throw new LlmError('Claude Wrapper Advanced returned an empty model catalog', 'INVALID_CATALOG')
  await client.usage(signal)
  if (stagedRef !== undefined) await ctx.credentials.set(stagedRef, apiKey)
  try {
    await replaceConfig(ctx, { ...instances, [id]: storedInstance(candidate) }, [...retired])
  } catch (error) {
    if (stagedRef !== undefined) await ctx.credentials.unset(stagedRef)
    throw error
  }
  if (stagedRef !== undefined && previousResolved?.apiKeyEnv !== undefined
    && previousResolved.apiKeyEnv !== stagedRef && ownsCredential(previousResolved.apiKeyEnv)
    && !Object.entries(instances).some(([other, value]) => other !== id && value.apiKeyEnv === previousResolved.apiKeyEnv)) {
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
  if (previous === undefined) throw new LlmError('Claude Wrapper Advanced instance does not exist', 'NO_PROVIDER_INSTANCE')
  const resolved = resolveInstance(instanceId, previous)
  delete instances[instanceId]
  const retired = new Set(config.retiredInstanceIds.get())
  retired.add(instanceId)
  await replaceConfig(ctx, instances, [...retired])
  if (ownsCredential(resolved.apiKeyEnv) && !Object.values(instances).some(value => value.apiKeyEnv === resolved.apiKeyEnv)) {
    await ctx.credentials.unset(resolved.apiKeyEnv)
  }
}

async function replaceConfig(
  ctx: Context,
  instances: Readonly<Record<string, VolatileSnapshot<ClaudeWrapperAdvancedInstanceConfig>>>,
  retiredInstanceIds: string[],
): Promise<void> {
  const entry = ctx.fiber.entry ?? ctx.configEditor.entries().find(candidate => candidate.fiber === ctx.fiber)
  if (entry === undefined) throw new LlmError('Claude Wrapper Advanced configuration entry is unavailable', 'INVALID_CONFIG')
  await ctx.configEditor.edit(entry, current => ({ ...current, instances, retiredInstanceIds }))
}

function decodeDraft(value: Readonly<Record<string, unknown>>): ClaudeWrapperAdvancedInstanceConfig {
  const allowed = new Set(['baseURL', 'retryPolicy'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new LlmError(`Claude Wrapper Advanced config field "${key}" is not editable`, 'INVALID_CONFIG')
  }
  const input = value as ClaudeWrapperAdvancedInstanceConfig
  resolveRetryPolicy(input.retryPolicy, 'provider-claude-wrapper-advanced retryPolicy')
  return input
}

function storedInstance(config: ResolvedInstanceConfig): ClaudeWrapperAdvancedInstanceConfig {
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
    familyId: CLAUDE_WRAPPER_ADVANCED_FAMILY_ID,
    provider: config.provider,
    displayName: config.displayName,
    enabled: config.enabled,
    active,
    settingsNs: CLAUDE_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
    settingsPath: ['instances', id],
    credential: configured ? 'configured' : 'missing',
  }
}

function catalogSource(
  provider: CompanionProviderRouteId,
  identity: string,
  client: ClaudeWireClient,
): CompanionProviderCatalogSource<ClaudeWireCatalog> {
  return {
    provider,
    identity,
    load: async signal => { await client.info(signal); return client.models(signal) },
    decode: decodeClaudeCatalogPayload,
    project: (catalog) => {
      const projected = projectCompanionCatalog(catalog)
      return { ...projected, provider: CompanionProviderId(provider) }
    },
  }
}

function accountSource(provider: CompanionProviderRouteId, identity: string, client: ClaudeWireClient, projection: ClaudeAccountProjection): CompanionProviderAccountSource {
  return { provider, identity, refresh: async signal => projection.acceptUsage(await client.usage(signal)) }
}

function validateConfig(config: {
  readonly instances: Readonly<Record<string, VolatileSnapshot<ClaudeWrapperAdvancedInstanceConfig>>>
  readonly retiredInstanceIds: readonly string[]
}): void {
  const retired = new Set(config.retiredInstanceIds)
  if (retired.size !== config.retiredInstanceIds.length) {
    throw new LlmError('Claude Wrapper Advanced retired instance ids must be unique', 'INVALID_CONFIG')
  }
  const routes = new Set<string>()
  for (const [id, value] of Object.entries(config.instances)) {
    if (retired.has(id)) throw new LlmError(`Claude Wrapper Advanced instance ${id} is retired`, 'INVALID_CONFIG')
    const resolved = resolveInstance(id, value)
    if (routes.has(resolved.provider)) throw new LlmError(`Claude Wrapper Advanced route ${resolved.provider} is duplicated`, 'INVALID_CONFIG')
    routes.add(resolved.provider)
  }
}

function resolveInstance(id: string, config: VolatileSnapshot<ClaudeWrapperAdvancedInstanceConfig>): ResolvedInstanceConfig {
  if (id.length === 0) throw new LlmError('Claude Wrapper Advanced instance id must be non-empty', 'INVALID_CONFIG')
  for (const key of Object.keys(config)) {
    if (!['displayName', 'enabled', 'provider', 'baseURL', 'apiKeyEnv', 'retryPolicy'].includes(key)) {
      throw new LlmError(`Claude Wrapper Advanced unknown instance field "${key}"`, 'INVALID_CONFIG')
    }
  }
  const provider = CompanionProviderId(config.provider ?? '')
  const apiKeyEnv = config.apiKeyEnv
  if (provider.length === 0 || apiKeyEnv === undefined || apiKeyEnv.length === 0) {
    throw new LlmError(`Claude Wrapper Advanced instance ${id} needs stable provider and credential references`, 'INVALID_CONFIG')
  }
  const displayName = config.displayName?.trim() ?? 'Claude Wrapper Advanced'
  if (displayName.length === 0) throw new LlmError(`Claude Wrapper Advanced instance ${id} needs a display name`, 'INVALID_CONFIG')
  return {
    displayName,
    enabled: config.enabled ?? false,
    provider,
    baseURL: normalizeServiceRoot(config.baseURL ?? ''),
    apiKeyEnv: credentialRef(apiKeyEnv),
    retryPolicy: resolveRetryPolicy(detachRetryPolicy(config.retryPolicy), `provider-claude-wrapper-advanced ${id} retryPolicy`),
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
  return ref.startsWith('DSH_COMPANION_CLAUDE_WRAPPER_ADVANCED_')
}

function routeId(instanceId: string): string {
  return CompanionProviderId(`claude-wrapper-advanced-${instanceId}`)
}

function sourceIdentity(baseURL: string, apiKey: string): string {
  return createHash('sha256').update('claude-wrapper-advanced-source-v1\0').update(baseURL).update('\0').update(apiKey).digest('hex')
}
