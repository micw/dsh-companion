import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProviderDetailsView, modelEnabled } from '../lib/types/client/ProviderDetails.js'
import { apply } from '../lib/types/client/index.js'
import { en } from '../lib/types/client/locales.js'

const require = createRequire(import.meta.url)

test('registers under the provider settings namespace and reads both Host authorities', async () => {
  const registrations = []
  const provider = 'codex-wrapper-advanced'
  const catalog = catalogSnapshot(provider)
  const account = accountSnapshot(provider)
  const settings = settingsBinder()
  const credentials = []
  const ctx = {
    effect(factory) { return factory() },
    locale: { register() { return () => {} } },
    slots: {
      inject(_name, register) { return register() },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
    remote: {
      settings: settings.service,
      llm: nativeService(),
      credentials: {
        async set(ref, value) { credentials.push({ ref, value }); return { ok: true, value: undefined } },
      },
      companionProviderCatalog: {
        async list() { return { ok: true, value: [catalog] } },
        async refresh() { return { ok: true, value: catalog } },
      },
      companionProviderAccounts: {
        async list() { return { ok: true, value: [account] } },
        async refresh() { return { ok: true, value: account } },
      },
    },
  }
  apply(ctx)
  await Promise.resolve()
  assert.deepEqual(registrations.map(item => item.options.key), ['sample-family-settings'])
  const registered = registrations[0]
  assert.equal(registered.options.name, 'settings.models.provider-card')
  assert.equal(registered.options.locale, 'dsh-companion.provider-settings')
  assert.equal(typeof registered.component, 'function')
  const operations = registered.options.inject()
  assert.deepEqual(await operations.load(provider), { catalog, account })
  assert.deepEqual(await operations.loadConfiguration(provider), {
    status: 'ready',
    writable: true,
    familyId: 'sample-family',
    providerRevision: 1,
    policyRevision: 1,
    provider: { enabled: true, baseURL: 'https://existing.example' },
    policy: { defaultModelState: 'enabled', providers: {} },
  })
  assert.deepEqual(await operations.refresh(provider), { catalog, account })
  await operations.saveProvider(provider, true, 'https://wrapper.example', 'new-key', 1)
  await operations.setModelEnabled(provider, 'gpt-5.6-sol', false, 1)
  assert.deepEqual(credentials, [])
  assert.deepEqual(ctx.remote.llm.saved, [{ familyId: 'sample-family', options: { instanceId: 'first', displayName: 'First', enabled: true, config: { baseURL: 'https://wrapper.example' }, credential: { kind: 'replace', value: 'new-key' } } }])
  assert.deepEqual(settings.mutations.map(item => item.namespace), [
    'dsh-companion-model-policy',
  ])
})

test('renders catalog freshness, models, plan, and allowance usage as quiet native controls', () => {
  const provider = 'codex-wrapper-advanced'
  const html = renderToStaticMarkup(ProviderDetailsView({
    state: { catalog: catalogSnapshot(provider), account: accountSnapshot(provider) },
    refreshing: false,
    onRefresh() {},
    t: key => en[key],
    modelEnabled: model => model === 'gpt-5.6-sol',
    onModelEnabled() {},
  }))
  assert.match(html, /DSH Companion provider details/u)
  assert.match(html, /Model catalog/u)
  assert.match(html, /gpt-5\.6-sol/u)
  assert.match(html, /aria-label="GPT-5\.6-Sol: Enabled"[^>]*checked=""/u)
  assert.doesNotMatch(html, /hidden-model/u)
  assert.match(html, /Plan: Plus/u)
  assert.match(html, /Weekly — 12[.,]5% used/u)
  assert.match(html, /<button type="button">Refresh<\/button>/u)
})

test('renders catalog descriptions as escaped read-only metadata and omits absent descriptions', () => {
  const catalog = catalogSnapshot('tensorx.first');
  catalog.models[0].description = 'Quantization: FP8 <script>alert("catalog")</script>';
  catalog.models.push({ id: 'plain', name: 'No description', hidden: false });
  const html = renderToStaticMarkup(ProviderDetailsView({
    state: { catalog }, refreshing: false, onRefresh() {}, t: key => en[key],
  }));
  assert.match(html, /<p class="model-description"><small>Quantization: FP8 &lt;script&gt;alert\(&quot;catalog&quot;\)&lt;\/script&gt;<\/small><\/p>/u);
  assert.equal((html.match(/class="model-description"/gu) ?? []).length, 1);
  assert.doesNotMatch(html, /<script|<input|<select|<textarea/u);
});

test('keeps a successful refresh half while reporting the other Host refusal', async () => {
  let registered
  const catalog = catalogSnapshot('codex-wrapper-advanced')
  const settings = settingsBinder()
  const ctx = {
    effect(factory) { return factory() },
    locale: { register() { return () => {} } },
    slots: {
      inject(_name, register) { return register() },
      register(options) { registered = options; return () => {} },
    },
    remote: {
      settings: settings.service,
      llm: nativeService(),
      credentials: { async set() { return { ok: true, value: undefined } } },
      companionProviderCatalog: {
        async list() { return { ok: false, error: { message: 'offline' } } },
        async refresh() { return { ok: true, value: catalog } },
      },
      companionProviderAccounts: {
        async list() { return { ok: true, value: [accountSnapshot('codex-wrapper-advanced')] } },
        async refresh() { return { ok: false, error: { message: 'quota unavailable' } } },
      },
    },
  }
  apply(ctx)
  await Promise.resolve()
  const operations = registered.inject()
  assert.deepEqual(await operations.load('codex-wrapper-advanced'), { error: 'offline' })
  assert.deepEqual(await operations.refresh('codex-wrapper-advanced'), {
    catalog,
    error: 'quota unavailable',
  })
  ctx.remote.companionProviderAccounts.list = async () => ({ ok: true, value: [] })
  ctx.remote.companionProviderAccounts.refresh = async () => { throw Error('Unregistered accounts must not refresh') }
  assert.deepEqual(await operations.refresh('openai-compatible.custom'), { catalog })
})

test('emits a materializable DSH lazy client bundle with only platform externals', async () => {
  const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let registered
  vm.runInContext(bundle, vm.createContext({
    window: { __ModuleLoader__: { load(value) { registered = value } } },
  }))
  assert.equal(registered.id, '@dsh-companion/ui-provider-settings')
  const exports = registered.factory((specifier) => {
    if (specifier === 'react' || specifier === 'react/jsx-runtime') return require(specifier)
    throw new Error(`unexpected external ${specifier}`)
  })
  assert.equal(typeof exports.apply, 'function')
})

function catalogSnapshot(provider) {
  return {
    provider,
    status: 'ready',
    generation: 2,
    refreshedAt: 100,
    refreshing: false,
    models: [
      { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', hidden: false },
      { id: 'hidden-model', name: 'Hidden', hidden: true },
    ],
  }
}

function accountSnapshot(provider) {
  return {
    provider,
    status: 'ready',
    observedAt: 100,
    refreshing: false,
    value: {
      provider,
      accountStatus: 'ready',
      plan: { id: 'plus', name: 'Plus' },
      allowances: [{
        id: 'global',
        name: 'Weekly',
        primary: { usedPercent: 12.5, windowSeconds: 604800 },
      }],
    },
  }
}

function settingsBinder() {
  const mutations = []
  const snapshots = [
    {
      ns: 'sample-family-settings',
      value: { instances: { first: { enabled: true, baseURL: 'https://existing.example' } } },
      revision: 1,
    },
    {
      ns: 'dsh-companion-model-policy',
      value: { defaultModelState: 'enabled', providers: {} },
      revision: 1,
    },
  ]
  return {
    mutations,
    service: {
      async describe() {
        return { ok: true, value: { writable: true, hasDocument: true, namespaces: snapshots } }
      },
      async mutate(namespace, ops, revision) {
        mutations.push({ namespace, ops, revision })
        const snapshot = snapshots.find(candidate => candidate.ns === namespace)
        return { ok: true, value: snapshot }
      },
    },
  }
}

function nativeService() {
  const saved = []
  return {
    saved,
    async listProviderFamilies() { return { ok: true, value: [{ id: 'sample-family', settingsNs: 'sample-family-settings' }] } },
    async listProviderInstances() { return { ok: true, value: [{ id: 'first', familyId: 'sample-family', provider: 'codex-wrapper-advanced', displayName: 'First', enabled: true, settingsNs: 'sample-family-settings', settingsPath: ['instances', 'first'] }] } },
    async saveProviderInstance(familyId, options) { saved.push({ familyId, options }); return { ok: true } },
  }
}

test('registers no assumed wrappers and joins same-family instance configuration by exact route', async () => {
  const registrations = []
  let families = []
  const ctx = {
    effect(factory) { return factory() },
    locale: { register() {} },
    slots: {
      inject(_name, factory) { return factory() },
      register(options) { registrations.push(options); return () => {} },
    },
    remote: {
      settings: { async describe() { return { ok: true, value: { writable: true, namespaces: [{
        ns: 'arbitrary', revision: 3,
        value: { instances: { a: { baseURL: 'https://a.example' }, b: { baseURL: 'https://b.example' } } },
      }] } } } },
      llm: {
        async listProviderFamilies() { return { ok: true, value: families } },
        async listProviderInstances() { return { ok: true, value: ['a', 'b'].map(id => ({
          id, familyId: 'arbitrary-family', provider: `manually-mapped-${id}`, enabled: true,
          settingsNs: 'arbitrary', settingsPath: ['instances', id],
        })) } },
      },
    },
  }
  apply(ctx)
  await Promise.resolve()
  assert.equal(registrations.length, 0)
  families = [{ id: 'arbitrary-family', settingsNs: 'arbitrary' }]
  apply(ctx)
  await Promise.resolve()
  assert.equal(registrations.length, 1)
  const operations = registrations[0].inject()
  assert.equal((await operations.loadConfiguration('manually-mapped-a')).provider.baseURL, 'https://a.example')
  assert.equal((await operations.loadConfiguration('manually-mapped-b')).provider.baseURL, 'https://b.example')
  await assert.rejects(operations.saveProvider('unknown', true, '', ''), /unavailable/u)
})

test('checkbox policy inherits family defaults while exact route policy takes precedence', () => {
  const family = 'native-family'
  const route = 'manually-mapped-route'
  const inherited = { defaultModelState: 'enabled', providers: {
    [family]: { defaultModelState: 'disabled', models: { allowed: 'enabled' } },
  } }
  assert.equal(modelEnabled(inherited, route, 'ordinary', family), false)
  assert.equal(modelEnabled(inherited, route, 'allowed', family), true)
  assert.equal(modelEnabled({ ...inherited, providers: {
    [family]: { enabled: false, models: { allowed: 'enabled' } },
  } }, route, 'allowed', family), false)
  const exact = { ...inherited, providers: {
    ...inherited.providers,
    [route]: { models: { ordinary: 'enabled', allowed: 'disabled' } },
  } }
  assert.equal(modelEnabled(exact, route, 'ordinary', family), true)
  assert.equal(modelEnabled(exact, route, 'allowed', family), false)
  assert.equal(modelEnabled(exact, route, 'other', family), false)
  const html = renderToStaticMarkup(ProviderDetailsView({
    state: { catalog: catalogSnapshot(route) }, refreshing: false, onRefresh() {},
    t: key => en[key], modelEnabled: model => modelEnabled(inherited, route, model, family),
    onModelEnabled() {},
  }))
  assert.match(html, /aria-label="GPT-5\.6-Sol: Disabled"/u)
  assert.doesNotMatch(html, /checked=""/u)
})


test('compatible model editor accepts bounded metadata and rejects unknown or duplicate fields', async () => {
  const { parseCompatibleConfig } = await import('../lib/types/client/compatibleConfig.js')
  const model = { id: 'manual', contextWindow: 10000, maxTokens: 1000, input: ['text', 'image'] }
  assert.deepEqual(parseCompatibleConfig('openai-responses', [model]), { protocol: 'openai-responses', models: [model] })
  assert.deepEqual(parseCompatibleConfig('openai-completions', []).models, [])
  for (const models of [[model, model], [{ ...model, apiKey: 'forbidden' }], [{ ...model, input: ['image', 'image'] }],
    [{ ...model, maxTokens: 10001 }], [{ id: 'missing-context' }], Array(101).fill(model)]) {
    assert.throws(() => parseCompatibleConfig('openai-responses', models))
  }
  assert.throws(() => parseCompatibleConfig('unknown', [model]))
})

test('endpoint profile defaults are finite and TensorX rejects Responses', async () => {
  const { endpointProfile, parseProfileConfig } = await import('../lib/types/client/compatibleConfig.js')
  for (const [family, baseURL, protocol] of [
    ['openai-compatible', '', 'openai-completions'],
    ['openai', 'https://api.openai.com/v1', 'openai-responses'],
    ['tensorx', 'https://api.tensorx.ai/v1', 'openai-completions'],
  ]) {
    assert.equal(endpointProfile(family).baseURL, baseURL)
    assert.equal(parseProfileConfig(family, undefined, undefined).protocol, protocol)
    if (family === 'openai-compatible') assert.deepEqual(parseProfileConfig(family, protocol, []).models, [])
    else {
      assert.deepEqual(parseProfileConfig(family, protocol, undefined), { protocol })
      assert.throws(() => parseProfileConfig(family, protocol, []), /discovery only/u)
    }
  }
  assert.equal(endpointProfile('openrouter'), undefined)
  assert.equal(endpointProfile('unknown'), undefined)
  assert.throws(() => parseProfileConfig('tensorx', 'openai-responses', []))
  assert.throws(() => parseProfileConfig('unknown', 'openai-completions', []))
})


test('discovery profiles ignore stored manual metadata on load and omit it from saves', async () => {
  for (const familyId of ['openai', 'tensorx']) {
    let registered
    const stored = { baseURL: 'https://existing.example', models: [{ legacy: 'unvalidated' }], unknown: true }
    const llm = nativeService()
    llm.listProviderFamilies = async () => ({ ok: true, value: [{ id: familyId, settingsNs: 'profile' }] })
    llm.listProviderInstances = async () => ({ ok: true, value: [{ id: 'first', familyId, provider: 'route', displayName: 'First', enabled: true, settingsNs: 'profile', settingsPath: [] }] })
    apply({ effect: factory => factory(), locale: { register() {} }, slots: {
      inject: (_name, register) => register(), register(options) { registered = options; return () => {} },
    }, remote: { llm, settings: { async describe() { return { ok: true, value: { writable: true, namespaces: [{ ns: 'profile', revision: 1, value: stored }] } } } } } })
    await Promise.resolve()
    const operations = registered.inject()
    const configuration = await operations.loadConfiguration('route')
    assert.equal(Object.hasOwn(configuration.provider, 'models'), false)
    await operations.saveProvider('route', true, stored.baseURL, '', 1, { protocol: configuration.provider.protocol })
    assert.equal(Object.hasOwn(llm.saved[0].options.config, 'models'), false)
    assert.equal(Object.hasOwn(llm.saved[0].options.config, 'modelOverrides'), false)
    assert.deepEqual(stored.models, [{ legacy: 'unvalidated' }])
    for (const models of [[], [{ id: 'manual', contextWindow: 1000, maxTokens: 100 }]]) {
      await assert.rejects(operations.saveProvider('route', true, '', '', 1, { protocol: configuration.provider.protocol, models }), /discovery only/u)
    }
    await assert.rejects(operations.saveProvider('route', true, '', '', 1, { protocol: configuration.provider.protocol, extra: true }), /Unknown/u)
    assert.equal(llm.saved.length, 1, 'rejected manual metadata must not call native save RPC')
  }
})


test('native profile editing SSR hides manual fields outside Custom', async () => {
  const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const familyId of ['openai', 'tensorx', 'openai-compatible']) {
    let module
    let component
    let stateIndex = 0
    const react = { ...require('react'), useEffect() {}, useCallback: fn => fn,
      useState(initial) { return [stateIndex++ === 1 ? { status: 'ready', writable: true, familyId, provider: { enabled: true } } : initial, () => {}] },
    }
    vm.runInContext(bundle, vm.createContext({ window: { __ModuleLoader__: { load(value) { module = value } } } }))
    const exports = module.factory(specifier => specifier === 'react' ? react : require(specifier))
    exports.apply({ effect: fn => fn(), locale: { register() {} }, slots: {
      inject: (_name, fn) => fn(), register(_options, value) { component = value; return () => {} },
    }, remote: { llm: { async listProviderFamilies() { return { ok: true, value: [{ settingsNs: 'profile' }] } } } } })
    await Promise.resolve()
    const html = renderToStaticMarkup(component({ provider: { provider: 'route' }, t: key => en[key] }))
    assert.equal(html.includes('<textarea'), familyId === 'openai-compatible')
    assert.equal(html.includes('Model overrides'), familyId === 'openai-compatible')
    assert.equal(html.includes('Each model requires'), familyId === 'openai-compatible')
  }
})
