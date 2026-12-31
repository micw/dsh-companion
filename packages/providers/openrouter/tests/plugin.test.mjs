import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { updateVolatile } from '@deepseek-ai/cosmokit'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import CompanionProviderAccounts from '@dsh-companion/provider-account'
import {
  Config,
  OPENROUTER_FAMILY_ID,
  OPENROUTER_SETTINGS_NAMESPACE,
  apply,
  inject,
  name,
} from '../lib/index.js'
import { catalogPayload, keyPayload } from './fixture.mjs'

test('defaults the provider family to no configured instances', () => {
  const value = Config({})
  assert.deepEqual(value.instances.get(), {})
  assert.deepEqual(value.retiredInstanceIds.get(), [])
})

test('registers one configured instance backed by catalog LKG and account services', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  const payload = catalogPayload()
  const incomplete = structuredClone(payload.data[0])
  incomplete.id = 'apodex/apodex-1.1-mini:free'
  incomplete.reasoning.supported_efforts = []
  delete incomplete.reasoning.default_effort
  payload.data.push(incomplete)
  payload.total_count = 2
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.endsWith('/models')) return Response.json(payload)
    if (url.endsWith('/key')) return Response.json(keyPayload())
    throw new Error(`unexpected request ${url}`)
  }
  const ctx = new Context()
  const catalog = memoryCatalog()
  const settings = memorySettings({
    instances: {
      primary: {
        displayName: 'OpenRouter Work',
        enabled: true,
        provider: 'openrouter-primary',
        baseURL: 'https://openrouter.example/api/v1',
        apiKeyEnv: 'OPENROUTER_API_KEY',
      },
    },
    retiredInstanceIds: [],
  })
  ctx.provide('settings', settings)
  ctx.provide('credentials', memoryCredentials({ OPENROUTER_API_KEY: 'openrouter-key' }))
  ctx.provide('companionProviderCatalog', catalog)
  ctx.provide('companionModelPolicy', { isEnabled: (_provider, model) => model !== 'disabled' })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  try {
    await fiber
    assert.deepEqual(ctx.llm.listProviderFamilies(), [{
      id: OPENROUTER_FAMILY_ID,
      displayName: 'OpenRouter',
      maxInstances: null,
      settingsNs: OPENROUTER_SETTINGS_NAMESPACE,
      instancesPath: ['instances'],
    }])
    assert.deepEqual(ctx.llm.listConfigurableProviders(), [])
    await waitFor(() => ctx.llm.listProviders().length === 1)
    assert.deepEqual(ctx.llm.listProviders(), [{ id: 'openrouter-primary', name: 'OpenRouter Work' }])
    assert.deepEqual(await ctx.llm.listProviderInstances(), [{
      id: 'primary',
      familyId: OPENROUTER_FAMILY_ID,
      provider: 'openrouter-primary',
      displayName: 'OpenRouter Work',
      enabled: true,
      active: true,
      settingsNs: OPENROUTER_SETTINGS_NAMESPACE,
      settingsPath: ['instances', 'primary'],
      credential: 'configured',
    }])
    await waitFor(() => catalog.snapshot('openrouter-primary')?.status === 'ready')
    assert.deepEqual((await ctx.llm.listModels('openrouter-primary')).map(model => model.id), [
      'acme/reasoner', incomplete.id,
    ])
    assert.equal((await ctx.llm.resolveModelInfo('openrouter-primary', incomplete.id)).reasoning, undefined)
    await waitFor(() => ctx.companionProviderAccounts.snapshot('openrouter-primary')?.status === 'ready')
    assert.deepEqual(new Set(calls.map(call => call.url)), new Set([
      'https://openrouter.example/api/v1/models',
      'https://openrouter.example/api/v1/key',
    ]))
    assert.ok(calls.every(call => call.init.headers.authorization === 'Bearer openrouter-key'))
    const account = ctx.companionProviderAccounts.snapshot('openrouter-primary').value
    assert.equal(account.credits, undefined)
    assert.equal(account.allowances[0].name, 'API key spending cap')
    assert.equal(account.allowances[0].primary.usedPercent, 25)
    assert.equal(account.allowances[0].primary.monetary.remainingNanos, 15_000_000_000)
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
    assert.deepEqual(ctx.llm.listProviders(), [])
    assert.deepEqual(ctx.llm.listProviderFamilies(), [])
    await ctx.fiber.dispose()
  }
})

test('shares one full metadata projection per durable generation, not per list/resolve operation', async (t) => {
  const originalFetch = globalThis.fetch
  const route = 'openrouter-primary'
  const baseURL = 'https://openrouter.example/api/v1'
  const calls = []
  let modelName = catalogPayload().data[0].name
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), authorization: init.headers.authorization })
    if (String(input).endsWith('/models')) {
      const payload = catalogPayload()
      payload.data[0].name = modelName
      return Response.json(payload)
    }
    if (String(input).endsWith('/key')) return Response.json(keyPayload())
    throw new Error(`unexpected request ${String(input)}`)
  }
  let projections = 0
  const sources = []
  const catalog = memoryCatalog((payload, source) => {
    sources.push(source)
    // Observe only the provider's full pi-ai projection, after the catalog
    // service's separate client-safe projection has already completed.
    Object.defineProperty(payload.data, 'map', { value(callback) {
      projections += 1
      return Array.prototype.map.call(this, callback)
    } })
  })
  const adapters = new Set()
  let holdNextResolve = false
  let entered
  let release
  const captured = new Promise(resolve => { entered = resolve })
  const released = new Promise(resolve => { release = resolve })
  for (const method of ['listModels', 'resolveModel']) {
    const original = PiAiAdapter.prototype[method]
    t.mock.method(PiAiAdapter.prototype, method, function (...args) {
      adapters.add(this)
      const result = original.apply(this, args)
      if (method === 'resolveModel' && holdNextResolve) {
        holdNextResolve = false
        entered()
        return released.then(() => result)
      }
      return result
    })
  }
  const ctx = new Context()
  const settings = memorySettings({ instances: { primary: {
    enabled: true, provider: route, baseURL, apiKeyEnv: 'OPENROUTER_API_KEY',
  } }, retiredInstanceIds: [] })
  const credentials = memoryCredentials({ OPENROUTER_API_KEY: 'fixture-key-one' })
  const resolveCredential = t.mock.method(credentials, 'resolve', credentials.resolve)
  ctx.provide('settings', settings)
  ctx.provide('credentials', credentials)
  ctx.provide('companionProviderCatalog', catalog)
  ctx.provide('companionModelPolicy', { isEnabled: () => true })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = await mountLoadedProvider(ctx, settings)
  try {
    await fiber
    await waitFor(() => ctx.llm.listProviders().length === 1)
    assert.equal(projections, 1, 'warm creates one immutable generation')
    const initialResolutions = resolveCredential.mock.callCount()
    const batch = async () => Promise.all(Array.from({ length: 12 }, () => Promise.all([
      ctx.llm.listModels(route), ctx.llm.resolveModelInfo(route, 'acme/reasoner'),
    ])))
    await batch()
    assert.equal(resolveCredential.mock.callCount() - initialResolutions, 36,
      '24 generation operations plus 12 PiAiAdapter list auth checks resolve current credentials')
    assert.equal(projections, 1)
    assert.equal(adapters.size, 1, 'the adapter WeakMap hits the same immutable generation')
    assert.equal(calls.filter(call => call.url.endsWith('/models')).length, 1)

    holdNextResolve = true
    const inFlight = ctx.llm.resolveModelInfo(route, 'acme/reasoner')
    await captured
    const originalName = modelName
    modelName = 'Refreshed model'
    await catalog.refresh(route)
    await batch()
    assert.equal(projections, 2, 'refresh creates exactly one new projection')
    assert.equal(adapters.size, 2)
    assert.equal((await ctx.llm.resolveModelInfo(route, 'acme/reasoner')).name, modelName)
    release()
    assert.equal((await inFlight).name, originalName, 'an in-flight operation retains its captured old generation')

    // A credential value change must be detected even without a notification.
    await credentials.set('OPENROUTER_API_KEY', 'fixture-key-two')
    await batch()
    assert.equal(projections, 3)
    assert.equal(adapters.size, 3)
    assert.notEqual(sources[0].identity, sources.at(-1).identity)
    assert.equal(calls.filter(call => call.url.endsWith('/models')).at(-1).authorization, 'Bearer fixture-key-two')
    assert.ok(sources.every(source => source.provider === route))

    // A notified epoch change invalidates even a same-value credential.
    ctx.emit('credentials/reference-updated', 'OPENROUTER_API_KEY')
    await waitFor(() => ctx.llm.listProviders().length === 1)
    await batch()
    assert.equal(projections, 4)
    assert.equal(adapters.size, 4)
    assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), [route])

    // A configuration replacement must not reuse a profile with old limits/URL.
    const entry = ctx.configEditor.entries()[0]
    await ctx.configEditor.edit(entry, current => ({ ...current, instances: {
      ...current.instances, primary: { ...current.instances.primary, baseURL: 'https://replacement.example/api/v1' },
    } }))
    await waitFor(() => ctx.llm.listProviders().length === 1)
    await batch()
    assert.equal(projections, 5)
    assert.equal(adapters.size, 5)
    assert.equal(calls.filter(call => call.url.endsWith('/models')).at(-1).url, 'https://replacement.example/api/v1/models')
    assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), [route])
    await credentials.unset('OPENROUTER_API_KEY')
    await assert.rejects(ctx.llm.resolveModelInfo(route, 'acme/reasoner'), /no credential/u)
    assert.equal(projections, 5, 'cached metadata never bypasses current credential resolution')
  } finally {
    release()
    await fiber.dispose()
    await ctx.fiber.dispose()
    globalThis.fetch = originalFetch
  }
})

test('lists the family but no instance or route for empty settings', async () => {
  const ctx = new Context()
  const settings = memorySettings({ instances: {}, retiredInstanceIds: [] })
  ctx.provide('settings', settings)
  ctx.provide('credentials', memoryCredentials({}))
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => false })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  await fiber
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(ctx.llm.listProviderFamilies()[0].id, OPENROUTER_FAMILY_ID)
  assert.deepEqual(await ctx.llm.listProviderInstances(), [])
  await fiber.dispose()
  await ctx.fiber.dispose()
})

test('creates, renames, and deletes isolated instances through the DSH family API', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/models')) return Response.json(catalogPayload())
    if (url.endsWith('/key')) return Response.json(keyPayload())
    throw new Error(`unexpected request ${url}`)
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
    const first = await ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      displayName: 'Work',
      enabled: true,
      config: { baseURL: 'https://openrouter.example/api/v1', maxRequestImages: 3, imageOffloadCountQuantum: 2, requestImageBudgetCount: 6, requestImageMaxDimension: 800 },
      credential: { kind: 'replace', value: 'work-key' },
    }, signal)
    assert.equal(settings.get().instances[first.id].maxRequestImages, 3)
    assert.equal(settings.get().instances[first.id].imageOffloadCountQuantum, 2)
    await assert.rejects(ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      instanceId: first.id, displayName: 'Invalid bounds', enabled: true,
      config: { maxRequestImages: 2, imageOffloadCountQuantum: 3 },
    }, signal), /imageOffloadCountQuantum must not exceed maxRequestImages/u)
    assert.equal(settings.get().instances[first.id].imageOffloadCountQuantum, 2)
    const second = await ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      displayName: 'Personal',
      enabled: true,
      config: { baseURL: 'https://openrouter.example/api/v1' },
      credential: { kind: 'replace', value: 'personal-key' },
    }, signal)
    assert.notEqual(first.id, second.id)
    assert.notEqual(first.provider, second.provider)
    await waitFor(() => ctx.llm.listProviders().length === 2)

    const renamed = await ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      instanceId: first.id,
      displayName: 'Work renamed',
      enabled: true,
      config: { baseURL: 'https://openrouter.example/api/v1' },
    }, signal)
    assert.equal(renamed.provider, first.provider)
    assert.equal(settings.get().instances[first.id].requestImageBudgetCount, 6)
    assert.equal(settings.get().instances[first.id].requestImageMaxDimension, 800)
    await assert.rejects(ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      instanceId: first.id, displayName: 'Invalid budget', enabled: true,
      config: { maxRequestImageBytes: 23 },
    }, signal), /four base64 bytes/u)
    await waitFor(() => ctx.llm.listProviders().some(provider => provider.name === 'Work renamed'))

    await ctx.llm.deleteProviderInstance(OPENROUTER_FAMILY_ID, second.id, signal)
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
  globalThis.fetch = async (input) => String(input).endsWith('/models')
    ? Response.json(catalogPayload())
    : Response.json(keyPayload())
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
    await assert.rejects(ctx.llm.saveProviderInstance(OPENROUTER_FAMILY_ID, {
      displayName: 'Rejected',
      enabled: true,
      config: {},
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

test('keeps the provider family separate from a legacy configurable-provider directory', async () => {
  const ctx = new Context()
  const settings = memorySettings({ instances: {}, retiredInstanceIds: [] })
  ctx.provide('settings', settings)
  ctx.provide('credentials', memoryCredentials({}))
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => false })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  ctx.llm.registerConfigurableProviders([{
    provider: 'openrouter',
    displayName: 'openrouter',
    settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'openrouter'],
  }])
  const fiber = mountProvider(ctx, settings)
  await fiber
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(ctx.llm.listProviderFamilies()[0].id, OPENROUTER_FAMILY_ID)
  assert.equal(ctx.llm.listConfigurableProviders()[0].settingsNs, 'llm-pi-ai')
  await fiber.dispose()
  await ctx.fiber.dispose()
})

async function mountLoadedProvider(ctx, settings) {
  await ctx.plugin(Loader)
  ctx.loader.internal = { version: 'v2', async import(pluginName) {
    assert.equal(pluginName, name)
    return { name, inject, Config, apply }
  } }
  let entry
  ctx.provide('configEditor', {
    entries: () => entry === undefined ? [] : [entry],
    async edit(target, change) {
      const next = change(settings.get(), {})
      await settings.replace(next)
      await target.update({ config: next })
    },
  })
  const id = await ctx.loader.create({ name, config: settings.get() })
  await ctx.loader.await()
  entry = ctx.loader.store[id]
  assert.ok(entry.fiber, 'real Loader activates the shipping provider plugin')
  return entry.fiber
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

function memoryCatalog(onCommit = () => {}) {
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
      registration.current = () => current === undefined ? undefined : { ...current }
      registration.cancelRefresh = () => {}
      return registration
    },
    async refresh(provider) {
      const entry = entries.get(provider)
      if (entry === undefined) throw new Error('missing source')
      const source = entry.source
      const payload = await source.load(new AbortController().signal)
      const snapshot = {
        ...source.project(payload),
        status: 'ready', generation: (snapshots.get(provider)?.generation ?? 0) + 1, refreshedAt: 1, refreshing: false,
      }
      snapshots.set(provider, snapshot)
      onCommit(payload, source)
      entry.setCurrent({ generation: snapshot.generation, payload })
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
