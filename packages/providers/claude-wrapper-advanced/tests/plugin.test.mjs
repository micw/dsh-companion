import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
const { updateVolatile } = createRequire(import.meta.resolve('@deepseek-ai/cordis'))('@deepseek-ai/cosmokit')
import LlmRuntime from '@deepseek-ai/dsh-llm'
import CompanionProviderAccounts from '@dsh-companion/provider-account'
import {
  Config,
  CLAUDE_WRAPPER_ADVANCED_FAMILY_ID,
  CLAUDE_WRAPPER_ADVANCED_SETTINGS_NAMESPACE,
  apply,
  inject,
  name,
} from '../lib/index.js'
const model = {
  id: 'model', name: 'Model', backend_model: 'wire-model', context_length: 1000,
  input_modalities: ['text'], efforts: { supported: ['low'], default: 'low' },
  knowledge_cutoff: null, aliases: [], limit_groups: ['global'],
}

function catalogPayload() { return { models: [model] } }
function keyPayload() { return { groups: [] } }
test('additional root fields do not create routes or prevent loading an empty family', async () => {
  const ctx = new Context()
  const settings = memorySettings({ enabled: true, baseURL: 'https://unused-old-wrapper.example', apiKeyEnv: 'UNUSED_OLD_KEY', extraOperatorMetadata: { retained: true }, instances: {}, retiredInstanceIds: [] })
  ctx.provide('settings', settings)
  ctx.provide('credentials', memoryCredentials({}))
  ctx.provide('companionProviderCatalog', memoryCatalog())
  ctx.provide('companionModelPolicy', { isEnabled: () => false })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  await fiber
  assert.deepEqual(ctx.llm.listProviders(), [])
  assert.equal(ctx.llm.listProviderFamilies()[0].id, CLAUDE_WRAPPER_ADVANCED_FAMILY_ID)
  assert.deepEqual(await ctx.llm.listProviderInstances(), [])
  await fiber.dispose()
  await ctx.fiber.dispose()
})

test('creates, renames, and deletes isolated instances while extra root configuration remains unused', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/info')) return Response.json({ service: 'claude-wrapper-advanced', version: '1.8.0' })
    if (url.endsWith('/models')) return Response.json(catalogPayload())
    if (url.endsWith('/usage')) return Response.json(keyPayload())
    throw new Error(`unexpected request ${url}`)
  }
  const ctx = new Context()
  const settings = memorySettings({ enabled: false, baseURL: 'https://unused-old-wrapper.example', apiKeyEnv: 'UNUSED_OLD_KEY', extraOperatorMetadata: true, instances: {}, retiredInstanceIds: [] })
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
    const first = await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, {
      displayName: 'Work',
      enabled: true,
      config: { baseURL: 'https://claude-wrapper-advanced.example/api/v1' },
      credential: { kind: 'replace', value: 'work-key' },
    }, signal)
    const second = await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, {
      displayName: 'Personal',
      enabled: true,
      config: { baseURL: 'https://claude-wrapper-advanced.example/api/v1' },
      credential: { kind: 'replace', value: 'personal-key' },
    }, signal)
    assert.notEqual(first.id, second.id)
    assert.notEqual(first.provider, second.provider)
    await waitFor(() => ctx.llm.listProviders().length === 2)

    const renamed = await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, {
      instanceId: first.id,
      displayName: 'Work renamed',
      enabled: true,
      config: { baseURL: 'https://claude-wrapper-advanced.example/api/v1' },
    }, signal)
    assert.equal(renamed.provider, first.provider)
    await waitFor(() => ctx.llm.listProviders().some(provider => provider.name === 'Work renamed'))

    await ctx.llm.deleteProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, second.id, signal)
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
  globalThis.fetch = async (input) => String(input).endsWith('/info') ? Response.json({ service: 'claude-wrapper-advanced', version: '1.8.0' }) : String(input).endsWith('/models')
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
    await assert.rejects(ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, {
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
      registration.current = () => current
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



test('isolates two endpoint credentials, catalogs, accounts, policy and failed saves', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const host = new URL(url).hostname
    calls.push({ host, key: init.headers.authorization })
    if (url.endsWith('/info')) return Response.json({ service: 'claude-wrapper-advanced', version: '1.8.0' })
    if (url.endsWith('/models')) return Response.json({ models: [{ ...model, id: host }] })
    if (url.endsWith('/usage')) return Response.json({ groups: [] })
    throw new Error('unexpected request')
  }
  const ctx = new Context()
  const settings = memorySettings({ instances: {}, retiredInstanceIds: [] })
  const credentials = memoryCredentials({})
  const catalog = memoryCatalog()
  const policies = []
  ctx.provide('settings', settings)
  ctx.provide('credentials', credentials)
  ctx.provide('companionProviderCatalog', catalog)
  ctx.provide('companionModelPolicy', { isEnabled: (...args) => { policies.push(args); return true } })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(CompanionProviderAccounts)
  const fiber = mountProvider(ctx, settings)
  const draft = (host, key) => ({ displayName: host, enabled: true, config: { baseURL: `https://${host}`, retryPolicy: { mode: 'normal', maxRetries: 7 } }, credential: { kind: 'replace', value: key } })
  try {
    await fiber
    const first = await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, draft('first.example', 'first-key'))
    const second = await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, draft('second.example', 'second-key'))
    await waitFor(() => ctx.llm.listProviders().length === 2)
    assert.deepEqual((await ctx.llm.listModels(first.provider)).map(x => x.id), ['first.example'])
    assert.deepEqual((await ctx.llm.listModels(second.provider)).map(x => x.id), ['second.example'])
    assert.equal((await ctx.llm.resolveModelInfo(second.provider, 'second.example')).provider, second.provider)
    assert.ok(policies.some(x => x[0] === second.provider && x[2] === CLAUDE_WRAPPER_ADVANCED_FAMILY_ID))
    await waitFor(() => ctx.companionProviderAccounts.snapshot(second.provider)?.status === 'ready')
    assert.equal(ctx.companionProviderAccounts.snapshot(second.provider).value.provider, second.provider)
    const otherSnapshot = catalog.snapshot(second.provider)
    const before = structuredClone(settings.get())
    const refs = credentials.refs()
    const networkCount = calls.length
    let credentialWrites = 0
    const setCredential = credentials.set
    credentials.set = async (...args) => { credentialWrites += 1; return setCredential(...args) }
    for (const retryPolicy of [{}, { mode: 'typo' }, { mode: 'normal', maxRetries: -1 }, { mode: 'always', unknown: true }]) {
      await assert.rejects(ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, {
        ...draft('first.example', 'replacement'), instanceId: first.id,
        config: { baseURL: 'https://first.example', retryPolicy },
      }), /retryPolicy/u)
      assert.deepEqual(settings.get(), before)
      assert.deepEqual(credentials.refs(), refs)
      assert.equal(credentialWrites, 0)
      assert.equal(calls.length, networkCount)
      assert.equal(catalog.snapshot(second.provider), otherSnapshot)
    }
    settings.failNextReplace(new Error('write failed'))
    await assert.rejects(ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, { ...draft('first.example', 'replacement'), instanceId: first.id }), /write failed/u)
    assert.deepEqual(settings.get(), before)
    assert.deepEqual(credentials.refs(), refs)
    await ctx.llm.saveProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, { instanceId: first.id, displayName: 'Disabled', enabled: false, config: {} })
    assert.equal(settings.get().instances[first.id].retryPolicy.maxRetries, 7)
    assert.equal(catalog.snapshot(first.provider), undefined)
    assert.equal(catalog.snapshot(second.provider), otherSnapshot)
    assert.equal(ctx.llm.listProviders()[0].id, second.provider)
    await ctx.llm.deleteProviderInstance(CLAUDE_WRAPPER_ADVANCED_FAMILY_ID, first.id)
    assert.equal(catalog.snapshot(second.provider), otherSnapshot)
    assert.ok(calls.every(x => x.key === (x.host === 'first.example' ? 'Bearer first-key' : 'Bearer second-key') || x.key === 'Bearer replacement'))
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})
