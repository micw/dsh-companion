/** Provider connection, catalog, policy, and allowance details inside one Models-page card. */

import { endpointProfile, parseProfileConfig, type CompatibleConfig, type CompatibleProtocol, type ModelOverride } from './compatibleConfig.js'
import { useCallback, useEffect, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelPolicyValue as ModelPolicySettings } from '@dsh-companion/model-policy'
import type {
  CompanionProviderAccountRemoteSnapshot,
  CompanionProviderCatalogRemoteSnapshot,
} from '@dsh-companion/provider-client/client'
import type { ProviderSettingsKey } from './locales.js'

/** Joined Host snapshots rendered for one provider route. */
export interface ProviderDetailsState {
  readonly catalog?: CompanionProviderCatalogRemoteSnapshot
  readonly account?: CompanionProviderAccountRemoteSnapshot
  readonly error?: string
}

/** Provider connection settings owned by the Host plugin. */
export interface ProviderConnectionSettings {
  readonly enabled?: boolean
  readonly protocol?: CompatibleProtocol
  readonly models?: readonly ModelOverride[]
  readonly baseURL?: string
}

/** Joined editable configuration needed by one provider card. */
export interface ProviderConfigurationState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly writable: boolean
  readonly providerRevision?: number
  readonly policyRevision?: number
  readonly provider?: ProviderConnectionSettings
  readonly familyId?: string
  readonly policy?: ModelPolicySettings
}

/** Registration-injected operations over canonical DSH services. */
export interface ProviderDetailsInjected {
  load(provider: string): Promise<ProviderDetailsState>
  loadConfiguration(provider: string): Promise<ProviderConfigurationState>
  refresh(provider: string): Promise<ProviderDetailsState>
  saveProvider(provider: string, enabled: boolean, baseURL: string, apiKey: string, revision?: number, compatible?: CompatibleConfig): Promise<void>
  setModelEnabled(provider: string, model: string, enabled: boolean, revision?: number): Promise<void>
}

/** Complete props derived from the Models slot, locale seat, and injected face. */
export type ProviderDetailsProps =
  & PropsRuntime<'settings.models.provider-card'>
  & PropsLocale<'dsh-companion.provider-settings'>
  & InjectFace<ProviderDetailsInjected>

/** Pure presentation props used after local request state has been resolved. */
export interface ProviderDetailsViewProps {
  readonly state: ProviderDetailsState
  readonly refreshing: boolean
  readonly onRefresh: () => void
  readonly t: (key: ProviderSettingsKey) => string
  readonly modelEnabled?: (model: string) => boolean
  readonly onModelEnabled?: (model: string, enabled: boolean) => void
}

/** Render and edit one provider while Host services retain every durable fact. */
export function ProviderDetails(props: ProviderDetailsProps) {
  const {
    provider, keyConfigured, load, refresh, saveProvider, setModelEnabled,
    loadConfiguration, t,
  } = props
  const [state, setState] = useState<ProviderDetailsState>({})
  const [configuration, setConfiguration] = useState<ProviderConfigurationState>({
    status: 'loading', writable: false,
  })
  const [refreshing, setRefreshing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [draftDirty, setDraftDirty] = useState(false)
  const [draftEnabled, setDraftEnabled] = useState(true)
  const [draftBaseURL, setDraftBaseURL] = useState('')
  const [draftProtocol, setDraftProtocol] = useState<CompatibleProtocol>('openai-completions')
  const [draftModels, setDraftModels] = useState('')
  const [draftApiKey, setDraftApiKey] = useState('')
  const [saveError, setSaveError] = useState<string>()
  const providerId = provider.provider

  useEffect(() => {
    if (draftDirty || configuration.provider === undefined) return
    setDraftEnabled(configuration.provider.enabled ?? true)
    setDraftBaseURL(configuration.provider.baseURL ?? endpointProfile(configuration.familyId)?.baseURL ?? '')
    setDraftProtocol(configuration.provider.protocol ?? endpointProfile(configuration.familyId)?.protocol ?? 'openai-completions')
    setDraftModels(configuration.provider.models === undefined ? '' : JSON.stringify(configuration.provider.models, null, 2))
  }, [configuration.provider, configuration.familyId, draftDirty])

  useEffect(() => {
    let active = true
    setConfiguration({ status: 'loading', writable: false })
    setDraftDirty(false)
    setDraftApiKey('')
    setSaveError(undefined)
    void load(providerId).then((next) => { if (active) setState(next) })
    void loadConfiguration(providerId).then((next) => { if (active) setConfiguration(next) })
    return () => { active = false }
  }, [load, loadConfiguration, providerId])

  const runRefresh = useCallback(() => {
    setRefreshing(true)
    void refresh(providerId).then(setState).finally(() => { setRefreshing(false) })
  }, [providerId, refresh])

  const runSave = useCallback(() => {
    let compatible: CompatibleConfig | undefined
    if (endpointProfile(configuration.familyId) !== undefined) {
      try { compatible = parseProfileConfig(configuration.familyId!, draftProtocol, configuration.familyId === 'openai-compatible' ? (draftModels.trim() ? JSON.parse(draftModels) : []) : undefined) }
      catch { setSaveError(t('invalidModels')); return }
    }
    setSaving(true)
    setSaveError(undefined)
    void saveProvider(providerId, draftEnabled, draftBaseURL, draftApiKey, configuration.providerRevision, compatible)
      .then(async () => {
        setConfiguration(await loadConfiguration(providerId))
        setDraftApiKey('')
        setDraftDirty(false)
      })
      .catch((error: unknown) => { setSaveError(error instanceof Error ? error.message : String(error)) })
      .finally(() => { setSaving(false) })
  }, [configuration.familyId, draftModels, draftProtocol, t, configuration.providerRevision, draftApiKey, draftBaseURL, draftEnabled, loadConfiguration, providerId, saveProvider])

  const enabled = useCallback(
    (model: string) => modelEnabled(configuration.policy, providerId, model, configuration.familyId),
    [configuration.policy, configuration.familyId, providerId],
  )
  const setEnabled = useCallback((model: string, value: boolean) => {
    void setModelEnabled(providerId, model, value, configuration.policyRevision).then(async () => {
      setConfiguration(await loadConfiguration(providerId))
    }).catch((error: unknown) => { setSaveError(error instanceof Error ? error.message : String(error)) })
  }, [configuration.policyRevision, loadConfiguration, providerId, setModelEnabled])

  return (
    <>
      {configuration.status !== 'ready' || configuration.provider === undefined
        ? <p>{t('settingsUnavailable')}</p>
        : (
          <form onSubmit={(event) => { event.preventDefault(); runSave() }}>
            <label>
              <input
                type="checkbox"
                checked={draftEnabled}
                disabled={!configuration.writable || saving}
                onChange={(event) => { setDraftEnabled(event.currentTarget.checked); setDraftDirty(true) }}
              />{' '}{t('providerEnabled')}
            </label>
            <label>
              {t('endpoint')}
              <input
                required={endpointProfile(configuration.familyId) !== undefined}
                maxLength={4096}
                type="url"
                value={draftBaseURL}
                disabled={!configuration.writable || saving}
                onChange={(event) => { setDraftBaseURL(event.currentTarget.value); setDraftDirty(true) }}
              />
            </label>
            {endpointProfile(configuration.familyId) !== undefined && <>
              <p>{t('profile')}: {endpointProfile(configuration.familyId)?.label}. {t('profileHelp')}</p>
              <label>{t('protocol')}<select value={draftProtocol} disabled={!configuration.writable || saving || endpointProfile(configuration.familyId)?.protocols.length === 1}
                onChange={event => { setDraftProtocol(event.currentTarget.value as CompatibleProtocol); setDraftDirty(true) }}>
                <option value="openai-completions">{t('completions')}</option>
                {endpointProfile(configuration.familyId)?.protocols.includes('openai-responses') && <option value="openai-responses">{t('responses')}</option>}
              </select></label>
              {configuration.familyId === 'openai-compatible' && <><label>{t('modelOverrides')}<textarea value={draftModels} rows={8} maxLength={100000} disabled={!configuration.writable || saving}
                onChange={event => { setDraftModels(event.currentTarget.value); setDraftDirty(true) }} /></label>
              <p>{t('modelOverridesHelp')}</p></>}
            </>}
            <label>
              {t('apiKey')}
              <input
                type="password"
                value={draftApiKey}
                placeholder={keyConfigured ? t('apiKeyConfigured') : t('apiKeyPlaceholder')}
                disabled={!configuration.writable || saving}
                onChange={(event) => { setDraftApiKey(event.currentTarget.value) }}
              />
            </label>
            <button type="submit" disabled={!configuration.writable || saving}>
              {saving ? t('saving') : t('save')}
            </button>
            {!configuration.writable && <p>{t('settingsReadOnly')}</p>}
          </form>
        )}
      {saveError === undefined ? null : <p role="alert">{saveError}</p>}
      <ProviderDetailsView
        state={state}
        refreshing={refreshing}
        onRefresh={runRefresh}
        t={t}
        modelEnabled={enabled}
        onModelEnabled={setEnabled}
      />
    </>
  )
}

/** Render resolved provider state without transport or subscription behavior. */
export function ProviderDetailsView({
  state, refreshing, onRefresh, t, modelEnabled: enabled, onModelEnabled,
}: ProviderDetailsViewProps) {
  const catalog = state.catalog
  const account = state.account?.value
  return (
    <section aria-label={t('sectionLabel')}>
      <div>
        <strong>{t('catalog')}</strong>{' '}
        <span>{catalog === undefined ? t('unavailable') : statusLabel(catalog.status, t)}</span>{' '}
        <button type="button" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? t('refreshing') : t('refresh')}
        </button>
      </div>
      {state.error === undefined ? null : <p role="alert">{t('refreshFailed')}: {state.error}</p>}
      {catalog === undefined ? null : (
        <details>
          <summary>{t('models')} ({String(catalog.models.filter(model => !model.hidden).length)})</summary>
          {catalog.models.length === 0
            ? <p>{t('noModels')}</p>
            : (
              <ul>
                {catalog.models.filter(model => !model.hidden).map(model => (
                  <li key={model.id}>
                    {enabled === undefined || onModelEnabled === undefined
                      ? null
                      : (
                        <input
                          type="checkbox"
                          aria-label={`${model.name}: ${enabled(model.id) ? t('enabledModel') : t('disabledModel')}`}
                          checked={enabled(model.id)}
                          onChange={(event) => { onModelEnabled(model.id, event.currentTarget.checked) }}
                        />
                      )}{' '}
                    <code>{model.id}</code> — {model.name}
                    {model.description ? <p className="model-description"><small>{model.description}</small></p> : null}
                  </li>
                ))}
              </ul>
            )}
        </details>
      )}
      {account === undefined ? null : (
        <details>
          <summary>{t('account')}</summary>
          {account.plan === undefined ? null : <p>{t('plan')}: {account.plan.name ?? account.plan.id}</p>}
          <strong>{t('allowances')}</strong>
          <ul>
            {account.allowances.map(allowance => (
              <li key={allowance.id}>
                {allowance.name ?? allowance.id}
                {allowance.primary === undefined
                  ? null
                  : ` — ${formatPercent(allowance.primary.usedPercent)} ${t('used')}${resetText(allowance.primary.resetsAt, t)}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

/** Resolve model policy with the same route-over-family precedence as the runtime. */
export function modelEnabled(
  policyValue: ModelPolicySettings | undefined,
  provider: string,
  model: string,
  familyId?: string,
): boolean {
  const routePolicy = policyValue?.providers?.[provider]
  const familyPolicy = familyId === undefined ? undefined : policyValue?.providers?.[familyId]
  const policy = routePolicy ?? familyPolicy
  if (policy?.enabled === false) return false
  const override = policy?.models?.[model]
  if (override !== undefined) return override === 'enabled'
  return (routePolicy?.defaultModelState ?? familyPolicy?.defaultModelState
    ?? policyValue?.defaultModelState ?? 'enabled') === 'enabled'
}

function statusLabel(
  status: CompanionProviderCatalogRemoteSnapshot['status'],
  t: (key: ProviderSettingsKey) => string,
): string {
  if (status === 'ready') return t('ready')
  if (status === 'stale') return t('stale')
  return t('unavailable')
}

function formatPercent(value: number): string {
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)}%`
}

function resetText(resetsAt: number | undefined, t: (key: ProviderSettingsKey) => string): string {
  return resetsAt === undefined ? '' : `; ${t('resets')} ${new Date(resetsAt * 1000).toLocaleString()}`
}
