import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { catalogPayload, keyPayload } from '../../openrouter/tests/fixture.mjs'

const require = createRequire(import.meta.url)
const profiles = [
  ['openai-compatible', 'custom'], ['openai', 'openai'],
  ['openrouter', 'openrouter'], ['tensorx', 'tensorx'],
]
const entryId = family => `dsh-companion-provider-${family}`

// The catalog seam stores generations in memory; discovery and native Save and
// Test still use the real profile clients, with only external HTTP replaced.
function memoryCatalog() {
  const sources = new Map()
  return {
    register(source) {
      const state = { source, current: undefined }
      sources.set(source.provider, state)
      const registration = () => { sources.delete(source.provider) }
      registration.replace = source => { state.source = source; state.current = undefined }
      registration.current = () => state.current
      registration.cancelRefresh = () => {}
      return registration
    },
    async refresh(provider) {
      const state = sources.get(provider)
      const payload = await state.source.load(new AbortController().signal)
      state.current = { generation: 1, payload }
      return { ...state.source.project(payload), generation: 1, status: 'ready', refreshing: false }
    },
    snapshot: () => undefined,
  }
}

test('actual Loader composes four native families with isolated volatile settings ownership', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'companion-profiles-'))
  // dir is the exact temporary directory allocated above, never a repository path.
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'cordis.json')
  await writeFile(file, JSON.stringify([
    { id: 'llm', name: require.resolve('@deepseek-ai/dsh-llm'), config: {} },
    ...profiles.map(([family, module]) => ({ id: entryId(family), name: new URL(`../lib/profiles/${module}.js`, import.meta.url).pathname, config: {} })),
  ]))
  const keys = new Map()
  const edits = []
  let rejectWrite = false
  let failDiscovery = false
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (failDiscovery) return Response.json({ error: 'fixture authentication failure' }, { status: 401 })
    if (url.hostname === 'openrouter.ai') {
      if (url.pathname.endsWith('/models')) return Response.json(catalogPayload())
      if (url.pathname.endsWith('/key')) return Response.json(keyPayload())
    }
    if (url.pathname.endsWith('/model/info')) return Response.json({ data: [] })
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'fixture-model' }] })
    throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`)
  }
  const ctx = await boot('companion-profile-composition-test', file, [], ctx => {
    ctx.provide('credentials', {
      resolve: async ref => keys.has(ref) ? { value: keys.get(ref), source: 'test' } : undefined,
      describe: async ref => ({ configured: keys.has(ref), writable: true }),
      set: async (ref, value) => { keys.set(ref, value) },
      unset: async ref => { keys.delete(ref) },
    })
    ctx.provide('settings', { configure: () => () => {} })
    ctx.provide('companionModelPolicy', { isEnabled: () => true })
    ctx.provide('companionProviderCatalog', memoryCatalog())
    ctx.provide('companionProviderAccounts', { register: () => {
      const dispose = () => {}
      dispose.replace = () => {}; dispose.cancelRefresh = () => {}
      return dispose
    } })
    ctx.provide('configEditor', {
      entries: () => [...ctx.loader.entries()],
      async edit(entry, change) {
        const next = change(structuredClone(entry.options.config ?? {}), {})
        if (rejectWrite) throw new Error('fixture disk write failed')
        edits.push(entry.options.id)
        await entry.update({ config: next })
        await writeFile(file, JSON.stringify([...ctx.loader.entries()].filter(entry => entry.options.id === 'llm' || profiles.some(([family]) => entry.options.id === entryId(family))).map(entry => entry.options)))
      },
    })
  })
  t.after(() => ctx.fiber.dispose())
  const entries = new Map([...ctx.loader.entries()].map(entry => [entry.options.id, entry]))
  const fibers = new Map(profiles.map(([family]) => [family, entries.get(entryId(family)).fiber]))
  const families = ctx.llm.listProviderFamilies()
  assert.deepEqual(families.map(family => family.id).sort(), profiles.map(([family]) => family).sort())
  assert.equal(new Set(families.map(family => family.settingsNs)).size, 4)
  assert.deepEqual(await ctx.llm.listProviderInstances(), [])
  assert.deepEqual(ctx.llm.listProviders(), [])

  const created = new Map()
  for (const [family] of profiles) {
    const result = await ctx.llm.saveProviderInstance(family, {
      displayName: `Fixture ${family}`, enabled: true,
      config: family === 'openai-compatible' ? { baseURL: 'https://custom.example/v1', protocol: 'openai-completions' } : {},
      credential: { kind: 'replace', value: `fixture-secret-${family}` },
    })
    created.set(family, result)
    assert.equal(edits.at(-1), entryId(family))
    for (const [other] of profiles) {
      assert.equal(entries.get(entryId(other)).fiber, fibers.get(other), `${other} fiber survives ${family} save`)
      assert.equal(Object.keys(entries.get(entryId(other)).options.config.instances ?? {}).length, created.has(other) ? 1 : 0)
    }
  }
  assert.equal((await ctx.llm.listProviderInstances()).length, 4)
  assert.equal(new Set([...created.values()].map(instance => instance.provider)).size, 4)
  assert.match(created.get('openai-compatible').provider, /^openai-compatible-/u)
  assert.match(created.get('openrouter').provider, /^openrouter-/u)
  assert.equal(keys.size, 4)
  assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-secret/u)

  const beforeKeys = [...keys]
  const beforeFile = await readFile(file, 'utf8')
  const beforeEdits = edits.length
  failDiscovery = true
  await assert.rejects(ctx.llm.saveProviderInstance('tensorx', {
    displayName: 'Rejected', enabled: true, config: {}, credential: { kind: 'replace', value: 'failed-auth-secret' },
  }))
  failDiscovery = false
  assert.deepEqual([...keys], beforeKeys)
  assert.equal(edits.length, beforeEdits)
  assert.equal(await readFile(file, 'utf8'), beforeFile)
  rejectWrite = true
  await assert.rejects(ctx.llm.saveProviderInstance('tensorx', {
    displayName: 'Rejected write', enabled: true, config: {}, credential: { kind: 'replace', value: 'failed-write-secret' },
  }), /disk write/u)
  rejectWrite = false
  assert.deepEqual([...keys], beforeKeys)
  assert.equal(await readFile(file, 'utf8'), beforeFile)

  const custom = created.get('openai-compatible')
  const renamed = await ctx.llm.saveProviderInstance('openai-compatible', {
    instanceId: custom.id, displayName: 'Renamed', enabled: true, config: {},
  })
  assert.equal(renamed.id, custom.id)
  assert.equal(renamed.provider, custom.provider)
  let remaining = profiles.length
  for (const [family] of profiles) {
    await entries.get(entryId(family)).update({ disabled: true })
    const instances = await ctx.llm.listProviderInstances()
    assert.equal(instances.length, --remaining)
    assert.equal(instances.some(instance => instance.id === created.get(family).id), false)
    assert.equal(ctx.llm.listProviders().length, remaining)
  }
  assert.deepEqual(await ctx.llm.listProviderInstances(), [])
  assert.deepEqual(ctx.llm.listProviders(), [])
})
