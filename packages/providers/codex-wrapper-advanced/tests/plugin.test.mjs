import { updateVolatile } from '@deepseek-ai/cosmokit'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import CompanionProviderAccounts from '@dsh-companion/provider-account'
import {
  CODEX_WRAPPER_ADVANCED_PROVIDER,
  CODEX_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
  Config,
  apply,
  inject,
  name,
} from '../lib/index.js'

const model = {
  id: 'model',
  model: 'wire-model',
  display_name: 'Model',
  description: null,
  hidden: false,
  input_modalities: ['text'],
  default_context_length: 1000,
  max_context_length: 1000,
  reasoning: { levels: ['low'], default: 'low', summary_supported: true },
}


test('image registration shares the enabled instance route without depending on chat catalog refresh', async () => {
  const ctx = new Context(); const routes = new Map()
  ctx.provide('configEditor', {})
  ctx.provide('credentials', { resolve: async () => undefined })
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  ctx.provide('companionImages', { register: provider => { routes.set(provider.id, provider); return () => routes.delete(provider.id) } })
  await ctx.plugin(LlmRuntime); await ctx.plugin(CompanionProviderAccounts)
  const fiber = ctx.plugin({ name, inject, Config, apply }, { instances: {
    active: { displayName: 'Images', provider: 'codex-images', enabled: true, baseURL: 'https://wrapper.example', apiKeyEnv: 'EXISTING_KEY' },
    disabled: { displayName: 'Off', provider: 'codex-off', enabled: false, baseURL: 'https://wrapper.example', apiKeyEnv: 'DISABLED_KEY' },
  } })
  try {
    await fiber; await waitFor(() => routes.size === 1)
    assert.equal(routes.get('codex-images').accountProvider, 'codex-images')
    assert.equal(routes.get('codex-images').model, 'gpt-image-2')
    assert.deepEqual(routes.get('codex-images').operations, ['generate', 'edit'])
    assert.deepEqual(ctx.llm.listProviders(), [])
    await fiber.dispose(); assert.equal(routes.size, 0)
  } finally { await ctx.fiber.dispose() }
})

test('defaults to zero instances', () => {
  assert.deepEqual({ ...Config({}).instances.get() }, {})
  assert.deepEqual([...Config({}).retiredInstanceIds.get()], [])
})

test('registers a configurable native route and loads its catalog through the generic LKG owner', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/wire/v1/info')) {
      return Response.json({ service: 'codex-api-wrapper', version: '1.8.0' })
    }
    if (String(url).endsWith('/wire/v1/models')) return Response.json({ models: [model] })
    if (String(url).endsWith('/wire/v1/usage')) {
      return Response.json({
        account: { plan: { id: 'plus', name: 'Plus' }, credits: null, spend_control: null, reset_credits: null },
        limits: { active_group: null, groups: [] },
        promo: null,
      })
    }
    throw new Error(`unexpected request ${String(url)}`)
  }
  const ctx = new Context()
  const catalog = memoryCatalog()
  ctx.provide('configEditor', {})
  ctx.provide('credentials', {
    resolve: async ref => String(ref) === 'CODEX_WRAPPER_ADVANCED_API_KEY'
      ? { value: 'wrapper-key', source: 'test' }
      : undefined,
  })
  ctx.provide('companionProviderCatalog', catalog)
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = ctx.plugin({ name, inject, Config, apply }, {
    enabled: false, baseURL: 'https://unused-old-wrapper.example', apiKeyEnv: 'UNUSED_OLD_KEY',
    extraOperatorMetadata: { retained: true },
    instances: { existing: { displayName: 'Codex', provider: CODEX_WRAPPER_ADVANCED_PROVIDER, enabled: true,
    baseURL: 'https://wrapper.example/prefix', apiKeyEnv: 'CODEX_WRAPPER_ADVANCED_API_KEY' } },
  })
  try {
    await fiber
    await waitFor(() => ctx.llm.listProviders().length === 1)
    assert.deepEqual(ctx.llm.listProviders(), [
      { id: CODEX_WRAPPER_ADVANCED_PROVIDER, name: 'Codex' },
    ])
    assert.equal(ctx.llm.listProviderFamilies()[0].id, CODEX_WRAPPER_ADVANCED_PROVIDER)
    const prepared = await ctx.llm.prepareCall({ provider: CODEX_WRAPPER_ADVANCED_PROVIDER, model: 'model' })
    assert.equal(prepared.retryPolicy.maxRetries, 3)
    assert.equal(prepared.retryPolicy.retryableCodes.includes('PROVIDER_UNAVAILABLE'), true)
    assert.equal(prepared.retryPolicy.retryableCodes.includes('PROVIDER_ERROR'), false)
    assert.equal(prepared.retryPolicy.retryableCodes.includes('UPSTREAM_BUFFER_LIMIT'), false)
    await waitFor(() => catalog.snapshot(CODEX_WRAPPER_ADVANCED_PROVIDER)?.status === 'ready')
    assert.deepEqual((await ctx.llm.listModels(CODEX_WRAPPER_ADVANCED_PROVIDER)).map(item => item.id), ['model'])
    await waitFor(() => ctx.companionProviderAccounts.snapshot(CODEX_WRAPPER_ADVANCED_PROVIDER)?.status === 'ready')
    assert.deepEqual(new Set(calls.map(call => call.url)), new Set([
      'https://wrapper.example/prefix/wire/v1/info',
      'https://wrapper.example/prefix/wire/v1/models',
      'https://wrapper.example/prefix/wire/v1/usage',
    ]))
    assert.equal(calls[0].init.headers.authorization, 'Bearer wrapper-key')
    assert.equal(catalog.snapshot(CODEX_WRAPPER_ADVANCED_PROVIDER).status, 'ready')
    assert.equal(ctx.companionProviderAccounts.snapshot(CODEX_WRAPPER_ADVANCED_PROVIDER).value.plan.id, 'plus')
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})

test('keeps an unconfigured provider dormant but visible for repair', async () => {
  const ctx = new Context()
  ctx.provide('configEditor', {})
  ctx.provide('credentials', { resolve: async () => undefined })
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = ctx.plugin({ name, inject, Config, apply }, {})
  await fiber
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(ctx.llm.listProviderFamilies()[0].id, CODEX_WRAPPER_ADVANCED_PROVIDER)
  await fiber.dispose()
  await ctx.fiber.dispose()
})

function memoryCatalog() {
  const entries = new Map()
  const snapshots = new Map()
  return {
    register(source) {
      let current
      const entry = { source, setCurrent: value => { current = value } }
      entries.set(source.provider, entry)
      const registration = () => {
        entries.delete(source.provider)
        snapshots.delete(source.provider)
        current = undefined
      }
      registration.replace = next => {
        entry.source = next
        current = undefined
      }
      registration.cancelRefresh = () => {}
      registration.current = () => current
      return registration
    },
    async refresh(provider) {
      const entry = entries.get(provider)
      if (entry === undefined) throw new Error('missing source')
      const source = entry.source
      const payload = await source.load(new AbortController().signal)
      const snapshot = {
        ...source.project(payload),
        status: 'ready', generation: 1, refreshedAt: 1, refreshing: false,
      }
      snapshots.set(provider, snapshot)
      entry.setCurrent({ generation: 1, payload })
      return snapshot
    },
    snapshot: provider => snapshots.get(provider),
  }
}

async function waitFor(predicate) {
  const deadline = Date.now() + 1000
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for provider state')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function mountProvider(ctx, settings) {
  const config = Config(settings.get())
  let ownerContext
  const entry = { get fiber() { return ownerContext?.fiber } }
  ctx.provide('configEditor', {
    entries: () => ownerContext === undefined ? [] : [entry],
    async edit(_entry, change) {
      const next = change(settings.get(), {})
      await settings.replace(next)
      const candidate = Config(next)
      updateVolatile(config.instances, candidate.instances)
      updateVolatile(config.retiredInstanceIds, candidate.retiredInstanceIds)
      ownerContext.emit('loader/volatile-update', [['instances'], ['retiredInstanceIds']])
    },
  })
  return ctx.plugin({
    name,
    inject,
    apply(child) {
      ownerContext = child
      return apply(child, config)
    },
  })
}

function memorySettings(initial) {
  let current = structuredClone(initial)
  let replaceFailure
  const watchers = new Set()
  return {
    get: () => current,
    failNextReplace: (error) => { replaceFailure = error },
    configure: () => () => {},
    async replace(section) {
      if (replaceFailure !== undefined) {
        const error = replaceFailure
        replaceFailure = undefined
        throw error
      }
      current = structuredClone(section)
      await Promise.all([...watchers].map(callback => callback(current, undefined)))
    },
    register() {
      return {
        get: () => current,
        watch(callback) { watchers.add(callback); return () => watchers.delete(callback) },
        async update(patch) {
          current = { ...current, ...structuredClone(patch) }
          await Promise.all([...watchers].map(callback => callback(current, undefined)))
        },
        async replace(section) {
          if (replaceFailure !== undefined) {
            const error = replaceFailure
            replaceFailure = undefined
            throw error
          }
          current = structuredClone(section)
          await Promise.all([...watchers].map(callback => callback(current, undefined)))
        },
      }
    },
  }
}

function memoryCredentials(initial) {
  const values = new Map(Object.entries(initial))
  return {
    refs: () => [...values.keys()],
    resolve: async ref => values.has(String(ref)) ? { value: values.get(String(ref)), source: 'test' } : undefined,
    describe: async ref => ({ configured: values.has(String(ref)), writable: true }),
    set: async (ref, value) => { values.set(String(ref), value) },
    unset: async ref => { values.delete(String(ref)) },
  }
}


test('creates, renames, and deletes isolated instances through the DSH family API', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = String(input)
    if (url.endsWith('/info')) return Response.json({ service: 'codex-api-wrapper', version: '1.8.0' })
    if (url.endsWith('/models')) return Response.json({ models: [model] })
    return Response.json({ account: {}, limits: { active_group: null, groups: [] }, promo: null })
  }
  const ctx = new Context()
  const settings = memorySettings({ instances: {}, retiredInstanceIds: [] })
  ctx.provide('settings', settings)
  ctx.provide('credentials', memoryCredentials({}))
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  try {
    await fiber
    const signal = new AbortController().signal
    const first = await ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
      displayName: 'Work',
      enabled: true,
      config: { baseURL: 'https://wrapper.example' },
      credential: { kind: 'replace', value: 'work-key' },
    }, signal)
    const second = await ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
      displayName: 'Personal',
      enabled: true,
      config: { baseURL: 'https://wrapper.example' },
      credential: { kind: 'replace', value: 'personal-key' },
    }, signal)
    assert.notEqual(first.id, second.id)
    assert.notEqual(first.provider, second.provider)
    assert.equal(first.provider, `codex-wrapper-advanced-${first.id}`)
    assert.notEqual(settings.get().instances[first.id].apiKeyEnv, settings.get().instances[second.id].apiKeyEnv)
    await waitFor(() => ctx.llm.listProviders().length === 2)
    assert.equal((await ctx.llm.listModels(first.provider))[0].provider, first.provider)
    assert.equal((await ctx.llm.listModels(second.provider))[0].provider, second.provider)
    await waitFor(() => ctx.companionProviderAccounts.snapshot(second.provider)?.status === 'ready')
    assert.equal(ctx.companionProviderAccounts.snapshot(second.provider).value.provider, second.provider)

    const renamed = await ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
      instanceId: first.id,
      displayName: 'Work renamed',
      enabled: true,
      config: { baseURL: 'https://wrapper.example' },
    }, signal)
    assert.equal(renamed.provider, first.provider)
    await waitFor(() => ctx.llm.listProviders().some(provider => provider.name === 'Work renamed'))

    await ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
      instanceId: second.id, displayName: 'Disabled', enabled: false, config: {},
    }, signal)
    assert.deepEqual(ctx.llm.listProviders().map(p => p.id), [first.provider])
    assert.equal(ctx.companionProviderAccounts.snapshot(second.provider), undefined)
    await ctx.llm.deleteProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, second.id, signal)
    await waitFor(async () => (await ctx.llm.listProviderInstances()).length === 1)
    assert.equal((await ctx.llm.listProviderInstances())[0].id, first.id)
    assert.ok(settings.get().retiredInstanceIds.includes(second.id))
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})


test('removes a staged credential when the instance settings commit fails', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async input => {
    const url = String(input)
    if (url.endsWith('/info')) return Response.json({ service: 'codex-api-wrapper', version: '1.8.0' })
    if (url.endsWith('/models')) return Response.json({ models: [model] })
    return Response.json({ account: {}, limits: { active_group: null, groups: [] }, promo: null })
  }
  const ctx = new Context()
  const settings = memorySettings({ instances: {}, retiredInstanceIds: [] })
  const credentials = memoryCredentials({})
  settings.failNextReplace(new Error('settings offline'))
  ctx.provide('settings', settings)
  ctx.provide('credentials', credentials)
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  try {
    await fiber
    await assert.rejects(ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
      displayName: 'Rejected',
      enabled: true,
      config: { baseURL: 'https://wrapper.example' },
      credential: { kind: 'replace', value: 'temporary-key' },
    }, new AbortController().signal), /settings offline/u)
    assert.deepEqual(settings.get().instances, {})
    assert.deepEqual(credentials.refs(), [])
    assert.deepEqual(await ctx.llm.listProviderInstances(), [])
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})

test('native save rejects malformed retry policy before network, secret writes, or persistence', async () => {
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests += 1; throw new Error('unexpected request') }
  const ctx = new Context()
  const initial = { instances: { existing: {
    displayName: 'Existing', enabled: false, provider: 'codex-wrapper-advanced-existing',
    baseURL: 'https://existing.example', apiKeyEnv: 'EXISTING_KEY',
  } }, retiredInstanceIds: [] }
  const settings = memorySettings(initial)
  const credentials = memoryCredentials({ EXISTING_KEY: 'existing-key' })
  let writes = 0
  const set = credentials.set
  credentials.set = async (...args) => { writes += 1; return set(...args) }
  ctx.provide('credentials', credentials)
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  try {
    await fiber
    for (const retryPolicy of [{}, { mode: 'typo' }, { mode: 'normal', maxRetries: 'bad' }, { mode: 'always', unexpected: true }]) {
      await assert.rejects(ctx.llm.saveProviderInstance(CODEX_WRAPPER_ADVANCED_PROVIDER, {
        displayName: 'Invalid', enabled: true,
        config: { baseURL: 'https://new.example', retryPolicy },
        credential: { kind: 'replace', value: 'candidate-key' },
      }, new AbortController().signal), /retryPolicy/u)
    }
    assert.equal(requests, 0)
    assert.equal(writes, 0)
    assert.deepEqual(settings.get(), initial)
    assert.deepEqual(credentials.refs(), ['EXISTING_KEY'])
  } finally {
    await fiber.dispose()
    await ctx.fiber.dispose()
    globalThis.fetch = originalFetch
  }
})
