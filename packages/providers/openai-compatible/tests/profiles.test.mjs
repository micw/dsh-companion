import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as custom from '../lib/profiles/custom.js'
import * as openai from '../lib/profiles/openai.js'
import * as tensorx from '../lib/profiles/tensorx.js'
import * as openrouter from '../lib/profiles/openrouter.js'
import { OpenAIClient } from '../lib/openai.js'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'

test('profiles register separate family identities and settings owners without network activity', async () => {
  const ctx = new Context()
  ctx.provide('credentials', { describe: async () => ({ configured: false }) })
  ctx.provide('configEditor', { entries: () => [] })
  ctx.provide('companionProviderCatalog', {})
  ctx.provide('companionModelPolicy', {})
  // OpenRouter retains its native account service requirement and implementation.
  ctx.provide('companionProviderAccount', {})
  await ctx.plugin(LlmRuntime)
  const fibers = []
  try {
    for (const profile of [custom, openai, tensorx]) {
      const fiber = ctx.plugin(profile, {})
      fibers.push(fiber)
      await fiber
    }
    const families = ctx.llm.listProviderFamilies()
    assert.deepEqual(families.map(f => f.id).sort(), ['openai', 'openai-compatible', 'tensorx'])
    assert.equal(new Set(families.map(f => f.settingsNs)).size, 3)
    assert.deepEqual(await ctx.llm.listProviderInstances(), [])
    await assert.rejects(ctx.llm.saveProviderInstance('tensorx', {
      displayName: 'Invalid protocol', enabled: true, config: { protocol: 'openai-responses' },
      credential: { kind: 'replace', value: 'fixture-key' },
    }), /Protocol is not supported/)
    for (const family of ['openai', 'tensorx']) {
      for (const models of [[], [{ id: 'obsolete' }], null]) {
        await assert.rejects(ctx.llm.saveProviderInstance(family, {
          displayName: 'Invalid models', enabled: false, config: { models },
          credential: { kind: 'replace', value: 'fixture-key' },
        }), /not editable/)
      }
    }
    assert.equal(openrouter.name, 'dsh-companion/provider-openrouter')
  } finally { for (const fiber of fibers.reverse()) await fiber.dispose() }
})

test('OpenAI discovery joins installed Pi catalog and leaves unknown models conservative', async () => {
  const known = openaiProvider().getModels()[0]
  assert.ok(known)
  const original = globalThis.fetch
  globalThis.fetch = async () => Response.json({ data: [{ id: known.id }, { id: 'unknown-future-model' }] })
  try {
    const result = await new OpenAIClient({ baseURL: 'https://api.openai.com/v1', apiKey: 'fixture', models: [{ id: 'obsolete', contextWindow: 1, maxTokens: 1 }, { id: known.id, contextWindow: 1, maxTokens: 1 }] }).models()
    assert.equal(result.data[0].contextWindow, known.contextWindow)
    assert.equal(result.data[0].reasoning, known.reasoning)
    assert.deepEqual(result.data[0].input, known.input)
    assert.deepEqual(result.data[1].input, ['text'])
    assert.equal(result.data[1].reasoning, false)
  } finally { globalThis.fetch = original }
})

for (const profile of [openai, tensorx]) {
  test(`${profile.name} preserves but ignores stored models on rename`, async () => {
    const ctx = new Context()
    const obsolete = [{ id: 'old', contextWindow: 1, maxTokens: 1 }]
    let raw = { instances: { stable: { enabled: false, models: obsolete } }, retiredInstanceIds: [] }
    const config = profile.Config(raw)
    let owner
    const entry = { get fiber() { return owner?.fiber } }
    let effects = 0
    ctx.provide('credentials', { set: async () => { effects++ }, resolve: async () => { effects++; throw Error('unexpected') } })
    ctx.provide('companionProviderCatalog', {})
    ctx.provide('companionModelPolicy', {})
    ctx.provide('configEditor', { entries: () => [entry], edit: async (_entry, change) => { raw = change(raw) } })
    await ctx.plugin(LlmRuntime)
    const original = globalThis.fetch
    globalThis.fetch = async url => { effects++; return Response.json({ data: String(url).endsWith('model/info') ? [] : [{ id: 'discovered' }] }) }
    const fiber = ctx.plugin({ name: profile.name, inject: profile.inject, apply(child) { owner = child; return profile.apply(child, config) } })
    try {
      await fiber
      const family = profile.name.split('provider-')[1]
      await assert.rejects(ctx.llm.saveProviderInstance(family, { instanceId: 'stable', displayName: 'Rejected', enabled: false, config: { models: [] }, credential: { kind: 'replace', value: 'fixture' } }), /not editable/)
      assert.equal(effects, 0)
      await ctx.llm.saveProviderInstance(family, { instanceId: 'stable', displayName: 'Renamed', enabled: false, config: {}, credential: { kind: 'replace', value: 'fixture' } })
      assert.deepEqual(raw.instances.stable.models, obsolete)
      assert.equal(raw.instances.stable.displayName, 'Renamed')
    } finally { globalThis.fetch = original; await fiber.dispose() }
  })
}
