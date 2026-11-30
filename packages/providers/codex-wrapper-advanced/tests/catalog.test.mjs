import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CODEX_WRAPPER_ADVANCED_PROVIDER,
  CodexCatalogGeneration,
  decodeCodexCatalogPayload,
  parseCodexWireCatalog,
  projectCompanionCatalog,
} from '../lib/index.js'

function catalogPayload(overrides = {}) {
  return parseCodexWireCatalog({
    models: [{
      id: 'gpt-5.6-sol',
      model: 'gpt-5.6-sol-wire',
      display_name: 'GPT-5.6-Sol',
      description: 'Frontier coding model.',
      hidden: false,
      input_modalities: ['text', 'image'],
      default_context_length: 272000,
      max_context_length: 872000,
      reasoning: {
        levels: ['none', 'low', 'high'],
        default: 'low',
        summary_supported: true,
      },
      ...overrides,
    }],
  })
}

function generation(overrides = {}) {
  return new CodexCatalogGeneration(catalogPayload(overrides))
}

test('projects base and explicit long-budget choices onto one wire model', () => {
  const catalog = generation()
  assert.deepEqual(catalog.listModels().map(model => ({ id: model.id, name: model.name })), [
    { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' },
    { id: 'gpt-5.6-sol:long', name: 'GPT-5.6-Sol (Long context)' },
  ])
  assert.equal(catalog.resolveModel('gpt-5.6-sol').context.contextWindow, 272000)
  assert.equal(catalog.resolveModel('gpt-5.6-sol:long').context.contextWindow, 872000)
  assert.equal(catalog.wireModel('gpt-5.6-sol'), 'gpt-5.6-sol-wire')
  assert.equal(catalog.wireModel('gpt-5.6-sol:long'), 'gpt-5.6-sol-wire')
})

test('projects capabilities and only adopts a selectable provider default', () => {
  const regular = generation().resolveModel('gpt-5.6-sol')
  assert.equal(regular.provider, CODEX_WRAPPER_ADVANCED_PROVIDER)
  assert.deepEqual(regular.inputModalities, ['text', 'image'])
  assert.deepEqual(regular.reasoning, {
    efforts: [
      { id: 'none', name: 'None' },
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    defaultEffort: 'low',
  })

  const providerOwned = generation({
    reasoning: {
      levels: ['low', 'high'],
      default: 'provider-default-not-in-levels',
      summary_supported: true,
    },
  }).resolveModel('gpt-5.6-sol')
  assert.deepEqual(providerOwned.reasoning, {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  })
})

test('keeps hidden models resolvable without advertising them', () => {
  const catalog = generation({ hidden: true })
  assert.deepEqual(catalog.listModels(), [])
  assert.equal(catalog.resolveModel('gpt-5.6-sol').id, 'gpt-5.6-sol')
})

test('rejects unknown modalities and empty supported intersections in both projections', () => {
  for (const input_modalities of [['text', 'video'], ['audio'], []]) {
    const payload = catalogPayload({ input_modalities })
    const expectedMessage = input_modalities.includes('video')
      ? /unsupported input modality "video"/u
      : /no supported input modalities/u
    for (const source of [payload, decodeCodexCatalogPayload(JSON.parse(JSON.stringify(payload)))]) {
      for (const project of [value => new CodexCatalogGeneration(value), projectCompanionCatalog]) {
        assert.throws(
          () => project(source),
          error => error.code === 'INVALID_CATALOG' && expectedMessage.test(error.message),
        )
      }
    }
  }
})

test('rejects genuinely duplicate wire model ids before projection', () => {
  const source = {
    id: 'gpt-5.6-sol',
    model: 'gpt-5.6-sol',
    display_name: 'Sol',
    description: null,
    hidden: false,
    input_modalities: ['text'],
    default_context_length: 100,
    max_context_length: 200,
    reasoning: { levels: ['low'], default: 'low', summary_supported: true },
  }
  assert.throws(
    () => new CodexCatalogGeneration(parseCodexWireCatalog({
      models: [source, { ...source }],
    })),
    error => error.code === 'PROTOCOL' && /duplicate id/u.test(error.message),
  )
})

test('omits known audio without inventing text or image support', () => {
  for (const input_modalities of [['audio', 'text'], ['image', 'audio']]) {
    const payload = catalogPayload({ input_modalities })
    const expected = input_modalities.filter(modality => modality !== 'audio')
    assert.deepEqual(new CodexCatalogGeneration(payload).resolveModel('gpt-5.6-sol').inputModalities, expected)
    assert.deepEqual(projectCompanionCatalog(payload).models[0].inputModalities, expected)
    assert.deepEqual(payload.models[0].inputModalities, input_modalities)
  }
})

test('GPT-6.2 Sol base and long budgets have exact live/LKG parity without audio or wire aliases', () => {
  const payload = catalogPayload({
    id: 'gpt-6.2-sol',
    model: 'gpt-6.2-sol',
    display_name: 'GPT-6.2-Sol',
    input_modalities: ['text', 'image', 'audio'],
    default_context_length: 500000,
    max_context_length: 872000,
    reasoning: { levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'low', summary_supported: true },
  })
  const rawSnapshot = JSON.stringify(payload)
  const restored = decodeCodexCatalogPayload(JSON.parse(rawSnapshot))
  assert.deepEqual(restored, payload)
  assert.deepEqual(restored.models[0].inputModalities, ['text', 'image', 'audio'])
  const live = new CodexCatalogGeneration(payload)
  const cold = new CodexCatalogGeneration(restored)
  const expectedReasoning = {
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id, name: `${id[0].toUpperCase()}${id.slice(1)}` })),
    defaultEffort: 'low',
  }
  for (const catalog of [live, cold]) {
    assert.deepEqual(catalog.listModels(), [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
      { id: 'gpt-6.2-sol:long', name: 'GPT-6.2-Sol (Long context)' },
    ].map(model => ({
      provider: CODEX_WRAPPER_ADVANCED_PROVIDER,
      ...model,
      description: 'Frontier coding model.',
      inputModalities: ['text', 'image'],
    })))
    assert.deepEqual(catalog.resolveModel('gpt-6.2-sol'), {
      ...catalog.listModels()[0],
      context: { contextWindow: 500000 },
      reasoning: expectedReasoning,
    })
    assert.deepEqual(catalog.resolveModel('gpt-6.2-sol:long'), {
      ...catalog.listModels()[1],
      context: { contextWindow: 872000 },
      reasoning: expectedReasoning,
    })
    assert.equal(catalog.wireModel('gpt-6.2-sol'), 'gpt-6.2-sol')
    assert.equal(catalog.wireModel('gpt-6.2-sol:long'), 'gpt-6.2-sol')
  }
  const expectedSettings = {
    provider: CODEX_WRAPPER_ADVANCED_PROVIDER,
    models: [{
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2-Sol',
      description: 'Frontier coding model.',
      hidden: false,
      inputModalities: ['text', 'image'],
      context: { default: 500000, maximum: 872000 },
      reasoning: {
        efforts: expectedReasoning.efforts.map(effort => effort.id),
        defaultEffort: 'low',
        summarySupported: true,
      },
    }],
  }
  expectedSettings.models.push({
    ...expectedSettings.models[0],
    id: 'gpt-6.2-sol:long',
    name: 'GPT-6.2-Sol (Long context)',
    context: { default: 872000, maximum: 872000 },
  })
  assert.deepEqual(projectCompanionCatalog(payload), expectedSettings)
  assert.deepEqual(projectCompanionCatalog(restored), expectedSettings)
  assert.equal(JSON.stringify(payload), rawSnapshot)
})

test('explicit wrapper long choices own their metadata without synthesized duplicates, live and restored', () => {
  for (const id of ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol']) {
    const base = catalogPayload({ id, model: id, default_context_length: 500000, input_modalities: ['text', 'image', 'audio'] }).models[0]
    const long = {
      ...base,
      id: `${id}:long`,
      displayName: 'Explicit long choice',
      description: 'Wrapper-owned metadata',
      defaultContextLength: 872000,
      reasoning: { levels: ['high'], default: 'high', summarySupported: false },
    }
    for (const models of [[base, long], [long, base]]) {
      const payload = decodeCodexCatalogPayload({ models })
      for (const source of [payload, decodeCodexCatalogPayload(JSON.parse(JSON.stringify(payload)))]) {
        const catalog = new CodexCatalogGeneration(source)
        assert.deepEqual(catalog.listModels().map(model => model.id), models.map(model => model.id))
        assert.equal(catalog.resolveModel(`${id}:long`).name, 'Explicit long choice')
        assert.equal(catalog.resolveModel(`${id}:long`).description, 'Wrapper-owned metadata')
        assert.equal(catalog.resolveModel(`${id}:long`).context.contextWindow, 872000)
        assert.deepEqual(catalog.resolveModel(`${id}:long`).inputModalities, ['text', 'image'])
        assert.deepEqual(catalog.resolveModel(`${id}:long`).reasoning, {
          efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high',
        })
        assert.equal(catalog.wireModel(`${id}:long`), id)
        const settings = projectCompanionCatalog(source)
        assert.deepEqual(settings.models.map(model => model.id), models.map(model => model.id))
        assert.deepEqual(settings.models.find(model => model.id === `${id}:long`), {
          id: `${id}:long`, name: 'Explicit long choice', description: 'Wrapper-owned metadata', hidden: false,
          inputModalities: ['text', 'image'], context: { default: 872000, maximum: 872000 },
          reasoning: { efforts: ['high'], defaultEffort: 'high', summarySupported: false },
        })
      }
    }
  }
})

test('does not invent a long variant without measured headroom or ownership', () => {
  assert.deepEqual(generation({ max_context_length: 272000 }).listModels().map(model => model.id), [
    'gpt-5.6-sol',
  ])
  const other = generation({ id: 'gpt-5.6-terra', model: 'gpt-5.6-terra' })
  assert.deepEqual(other.listModels().map(model => model.id), ['gpt-5.6-terra'])
})

test('projects the new Sol long-budget choice', () => {
  const catalog = generation({
    id: 'gpt-6-sol',
    model: 'gpt-6-sol-wire',
    display_name: 'GPT-6-Sol',
  })
  assert.deepEqual(catalog.listModels().map(model => ({ id: model.id, name: model.name })), [
    { id: 'gpt-6-sol', name: 'GPT-6-Sol' },
    { id: 'gpt-6-sol:long', name: 'GPT-6-Sol (Long context)' },
  ])
  assert.equal(catalog.resolveModel('gpt-6-sol:long').context.contextWindow, 872000)
  assert.equal(catalog.wireModel('gpt-6-sol:long'), 'gpt-6-sol-wire')
})

test('projects GPT-6.1 Sol with the measured long budget and no unsupported none effort', () => {
  const payload = catalogPayload({
    id: 'gpt-6.1-sol',
    model: 'gpt-6.1-sol',
    display_name: 'GPT-6.1-Sol',
    reasoning: { levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'low', summary_supported: true },
  })
  const catalog = new CodexCatalogGeneration(payload)
  assert.deepEqual(catalog.listModels().map(model => model.id), ['gpt-6.1-sol', 'gpt-6.1-sol:long'])
  assert.equal(catalog.resolveModel('gpt-6.1-sol:long').context.contextWindow, 872000)
  assert.equal(catalog.wireModel('gpt-6.1-sol:long'), 'gpt-6.1-sol')
  assert.deepEqual(catalog.resolveModel('gpt-6.1-sol').reasoning, {
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id, name: `${id[0].toUpperCase()}${id.slice(1)}` })),
    defaultEffort: 'low',
  })
  assert.deepEqual(projectCompanionCatalog(payload).models.map(model => ({
    id: model.id,
    context: model.context,
    reasoning: model.reasoning,
  })), [
    {
      id: 'gpt-6.1-sol',
      context: { default: 272000, maximum: 872000 },
      reasoning: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'low', summarySupported: true },
    },
    {
      id: 'gpt-6.1-sol:long',
      context: { default: 872000, maximum: 872000 },
      reasoning: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'low', summarySupported: true },
    },
  ])
})
