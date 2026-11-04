/** DSH Web Models-card contribution for Companion-managed provider state. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import type {} from '@dsh-companion/provider-client/client'
import type {
  CompanionProviderAccountRemoteSnapshot,
  CompanionProviderCatalogRemoteSnapshot,
} from '@dsh-companion/provider-client/client'
import { endpointProfile, parseProfileConfig } from './compatibleConfig.js'
import { ProviderDetails } from './ProviderDetails.js'
import type {
  ProviderConfigurationState,
  ProviderDetailsInjected,
  ProviderDetailsState,
} from './ProviderDetails.js'
import type { ModelPolicyValue as ModelPolicySettings } from '@dsh-companion/model-policy'
import { en, zh } from './locales.js'
import type { ProviderSettingsKey } from './locales.js'

export type {
  ProviderConfigurationState,
  ProviderDetailsInjected,
  ProviderDetailsProps,
  ProviderDetailsState,
} from './ProviderDetails.js'
export type { ProviderSettingsKey } from './locales.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-companion.provider-settings': ProviderSettingsKey
  }
}

const NS = 'dsh-companion.provider-settings'
const POLICY_NAMESPACE = 'dsh-companion-model-policy'
/** Services required by the provider settings card. */
export const inject = [
  'slots', 'locale', 'remote', 'remote.settings', 'remote.companionProviderCatalog',
  'remote.companionProviderAccounts', 'remote.llm',
]

/** Register provider-card details for every Companion-managed dynamic route. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-companion provider settings: dictionaries')
  ctx.effect(() => {
    let active = true
    const disposers: (() => void)[] = []
    void ctx.remote.llm.listProviderFamilies().then(result => {
      if (!active || !result.ok) return
      for (const namespace of new Set(result.value.map(family => family.settingsNs))) {
        const operations: ProviderDetailsInjected = {
          load: provider => loadProvider(ctx, provider),
          loadConfiguration: provider => loadConfiguration(ctx, provider),
          refresh: async provider => {
            const accounts = await ctx.remote.companionProviderAccounts.list()
            if (!accounts.ok) return { error: accounts.error.message }
            const catalog = await ctx.remote.companionProviderCatalog.refresh(provider)
            if (!accounts.value.some(account => account.provider === provider)) {
              return catalog.ok ? { catalog: catalog.value } : { error: catalog.error.message }
            }
            return joinResults(catalog, await ctx.remote.companionProviderAccounts.refresh(provider))
          },
          saveProvider: async (provider, enabled, baseURL, apiKey, _revision, compatible) => {
            const instances = await ctx.remote.llm.listProviderInstances()
            if (!instances.ok) throw instances.error
            const instance = instances.value.find(item => item.provider === provider)
            if (instance === undefined) throw new Error('The requested provider instance is unavailable')
            if (compatible !== undefined && !endpointProfile(instance.familyId)) throw new Error('Endpoint configuration requires the OpenAI-compatible family')
            if (compatible !== undefined && Object.keys(compatible).some(key => !['protocol', 'models'].includes(key))) throw new Error('Unknown endpoint configuration field')
            const config = compatible === undefined ? {} : parseProfileConfig(instance.familyId, compatible.protocol, compatible.models)
            const key = apiKey.trim()
            const saved = await ctx.remote.llm.saveProviderInstance(instance.familyId, {
              instanceId: instance.id,
              displayName: instance.displayName,
              enabled,
              config: { ...config, ...(baseURL.trim() === '' ? {} : { baseURL: baseURL.trim() }) },
              ...(key === '' ? {} : { credential: { kind: 'replace' as const, value: key } }),
            })
            if (!saved.ok) throw saved.error
          },
          setModelEnabled: async (provider, model, enabled, revision) => {
            const changed = await ctx.remote.settings.mutate(POLICY_NAMESPACE, [{
              op: 'set', path: ['providers', provider, 'models', model],
              value: enabled ? 'enabled' : 'disabled',
            }], revision)
            if (!changed.ok) throw changed.error
          },
        }
        disposers.push(ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card', key: namespace, locale: NS,
          inject: () => operations,
        }, ProviderDetails)))
      }
    })
    return () => { active = false; for (const dispose of disposers) dispose() }
  }, 'dsh-companion provider settings: family cards')
}

async function loadConfiguration(ctx: Context, provider: string): Promise<ProviderConfigurationState> {
  const [result, instances] = await Promise.all([
    ctx.remote.settings.describe(), ctx.remote.llm.listProviderInstances(),
  ])
  if (!result.ok || !instances.ok) return { status: 'error', writable: false }
  const instance = instances.value.find(item => item.provider === provider)
  const namespace = result.value.namespaces.find(item => item.ns === instance?.settingsNs)
  if (instance === undefined || namespace === undefined) return { status: 'error', writable: result.value.writable }
  let profile: unknown = namespace.value
  for (const segment of instance.settingsPath) profile = record(profile)?.[segment]
  const policy = result.value.namespaces.find(item => item.ns === POLICY_NAMESPACE)
  return {
    status: 'ready', writable: result.value.writable,
    familyId: instance.familyId,
    providerRevision: namespace.revision,
    ...(policy === undefined ? {} : { policyRevision: policy.revision }),
    provider: { enabled: instance.enabled,
      ...(typeof record(profile)?.baseURL === 'string' ? { baseURL: record(profile)!.baseURL as string } : endpointProfile(instance.familyId) ? { baseURL: endpointProfile(instance.familyId)!.baseURL } : {}),
      ...(endpointProfile(instance.familyId) ? parseProfileConfig(instance.familyId, record(profile)?.protocol, instance.familyId === 'openai-compatible' ? record(profile)?.models : undefined) : {}),
    },
    policy: record(policy?.value) ?? {},
  }
}

async function loadProvider(ctx: Context, provider: string): Promise<ProviderDetailsState> {
  const [catalogs, accounts] = await Promise.all([
    ctx.remote.companionProviderCatalog.list(),
    ctx.remote.companionProviderAccounts.list(),
  ])
  if (!catalogs.ok) return { error: catalogs.error.message }
  if (!accounts.ok) return { error: accounts.error.message }
  const catalog = found(catalogs.value, provider)
  const account = found(accounts.value, provider)
  return {
    ...catalog === undefined ? {} : { catalog },
    ...account === undefined ? {} : { account },
  }
}

function joinResults(
  catalog: Awaited<ReturnType<Context['remote']['companionProviderCatalog']['refresh']>>,
  account: Awaited<ReturnType<Context['remote']['companionProviderAccounts']['refresh']>>,
): ProviderDetailsState {
  const error = !catalog.ok
    ? catalog.error.message
    : !account.ok ? account.error.message : undefined
  return {
    ...catalog.ok ? { catalog: catalog.value } : {},
    ...account.ok ? { account: account.value } : {},
    ...error === undefined ? {} : { error },
  }
}

function found<T extends { readonly provider: string }>(values: readonly T[], provider: string): T | undefined {
  return values.find(value => value.provider === provider)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export type { CompanionProviderAccountRemoteSnapshot, CompanionProviderCatalogRemoteSnapshot }
