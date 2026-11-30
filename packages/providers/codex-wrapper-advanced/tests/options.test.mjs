import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODEX_WRAPPER_ADVANCED_PROVIDER as provider,
  CodexCatalogGeneration,
  CodexWrapperAdvancedAdapter,
  parseCodexWireCatalog,
  projectCompanionCatalog,
} from '../lib/index.js'
import { decodeCodexCatalogPayload } from '../lib/catalog.js'

const base = 'gpt-6.1-sol'
const wire = {
  id: base,
  model: 'upstream-sol',
  display_name: 'Sol',
  hidden: false,
  input_modalities: ['text'],
  default_context_length: 200,
  max_context_length: 900,
  reasoning: { levels: ['medium'], default: 'medium', summary_supported: true },
}
const standard = { id: 'standard', name: 'Standard' }
const speed = { id: 'speed', name: 'Speed', default_value: 'standard', values: [standard, { id: 'fast', name: 'Fast', description: 'Provider description' }] }
const context = { id: 'context', name: 'Context', default_value: 'standard', values: [standard, { id: 'long', name: 'Long' }] }
const legacy = { ...wire, id: `${base}:long`, model: 'legacy-upstream', default_context_length: 900 }

function payload(model_options = [speed, context]) {
  return parseCodexWireCatalog({ models: [legacy, { ...wire, model_options }] })
}

function selection(catalog, speed, context) {
  return catalog.resolveModel(base).optionSelections.find(({ values }) => values.speed === speed && values.context === context).model
}

test('projects option combinations, preserves durable base and Long IDs, and restores through LKG', () => {
  const live = payload()
  const restored = decodeCodexCatalogPayload(JSON.parse(JSON.stringify(live)))
  const catalog = new CodexCatalogGeneration(restored)
  assert.deepEqual(restored, live)
  assert.equal(selection(catalog, 'standard', 'standard'), base)
  assert.equal(selection(catalog, 'standard', 'long'), `${base}:long`)
  const fastLong = selection(catalog, 'fast', 'long')
  assert.equal(catalog.resolveModel(fastLong).context.contextWindow, 900)
  assert.equal(catalog.resolveModel(selection(catalog, 'fast', 'standard')).context.contextWindow, 200)
  assert.equal(catalog.wireModel(`${base}:long`), 'upstream-sol')
  assert.deepEqual(catalog.wireOptions(fastLong), { speed: 'fast', context: 'long' })
  assert.equal(catalog.wireOptions(base), undefined)
  assert.equal(catalog.listModels().filter(model => !model.catalogHidden).length, 1)
  assert.equal(catalog.listModels().length, 4)
  const generic = projectCompanionCatalog(restored)
  assert.deepEqual(generic.models.map(model => model.id), [base])
  assert.deepEqual(generic.models[0].optionSelections, catalog.resolveModel(base).optionSelections)
  assert.equal(generic.models[0].options[0].values[1].description, 'Provider description')
  const reordered = new CodexCatalogGeneration(payload([
    { ...context, name: 'Context window', values: [...context.values].reverse() },
    { ...speed, values: [...speed.values].reverse() },
  ]))
  assert.equal(selection(reordered, 'fast', 'long'), fastLong)
})

test('rejects malformed or oversized option metadata instead of silently dropping it', () => {
  for (const options of [null, [], [speed, speed], [{ ...speed, default_value: 'unknown' }],
    [{ ...speed, values: [standard, standard] }], [
      { ...speed, values: Array.from({ length: 257 }, (_, i) => ({ id: `${i}`, name: `${i}` })) },
    ]]) {
    assert.throws(() => payload(options), /model_options/u)
  }
})

test('sends selected options without leaking selection IDs and honors Long policy independently', async () => {
  const catalog = new CodexCatalogGeneration(payload())
  const calls = []
  const enabled = new Set([base])
  const adapter = new CodexWrapperAdvancedAdapter({
    generation: async () => ({ catalog, client: {
      async * responses(request) {
        calls.push(request)
        yield { type: 'done', stopReason: 'end_turn' }
      },
    } }),
    imageUrl: async () => { throw new Error('Unexpected image') },
    modelEnabled: (_, model) => enabled.has(model),
  })
  const fast = selection(catalog, 'fast', 'standard')
  const fastLong = selection(catalog, 'fast', 'long')
  assert.deepEqual((await adapter.listModels(provider)).map(model => model.id), [base, fast])
  await assert.rejects(adapter.prepareCall(provider, fastLong), /disabled/u)
  const prepared = await adapter.prepareCall(provider, fast)
  await Array.fromAsync(prepared.stream({ provider, model: fast, messages: [], reasoningEffort: 'medium' }))
  assert.equal(calls[0].model, 'upstream-sol')
  assert.deepEqual(calls[0].model_options, { speed: 'fast' })
  assert.equal(calls[0].effort, 'medium')
  enabled.delete(base)
  enabled.add(`${base}:long`)
  assert.deepEqual((await adapter.listModels(provider)).map(model => [model.id, model.catalogHidden]), [
    [`${base}:long`, undefined], [fastLong, undefined],
  ])
  await Array.fromAsync(adapter.stream({ provider, model: fastLong, messages: [] }))
  assert.deepEqual(calls[1].model_options, { speed: 'fast', context: 'long' })
})
