import assert from 'node:assert/strict'
import test from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import CompanionModelPreferences from '../lib/index.js'
import remote from '../lib/typert.remote-client.js'

const sample = { provider: 'example', model: 'family/model', options: { context: 'long' }, reasoningEffort: 'high' }

// Exercise the real domain's validation, write ordering and close behavior over a memory backend.
async function open(t, records = {}) {
  const ctx = new Context()
  const unit = {
    closed: false,
    async loadAll() { return { tables: { preferences: structuredClone(records) } } },
    async putRecord(table, key, value) { records[key] = structuredClone(value) },
    async deleteRecord(table, key) { delete records[key] },
    async close() { unit.closed = true },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv: { open: async () => unit } }) } })
  ctx.provide('storageDomain', new DomainFacility(ctx, { backend: 'memory' }))
  const service = new CompanionModelPreferences(ctx)
  const dispose = () => ctx.fiber.dispose()
  t.after(dispose)
  await service[Service.init]()
  return { service, dispose, unit, records }
}

test('publishes the three typed Remote methods with named wire parameters', () => {
  assert.equal(remote.package, '@dsh-companion/model-preferences')
  assert.deepEqual(Object.fromEntries(remote.descriptors.map(d => [
    `${d.namespace}/${d.method}`, d.parameters.map(p => p.name),
  ])), {
    'companionModelPreferences/list': [],
    'companionModelPreferences/set': ['preference'],
    'companionModelPreferences/reset': ['provider', 'model'],
  })
  const list = remote.descriptors.find(d => d.method === 'list').result.create()
  assert.deepEqual(list.parse([sample]), [sample])
  assert.equal(list.safeParse([{ ...sample, options: { speed: true } }]).success, false)
})

test('isolates provider/model pairs, replaces all fields and restores committed choices', async t => {
  const { service, records, dispose, unit } = await open(t)
  assert.deepEqual(service.list(), [])
  const second = { ...sample, provider: 'example/family', model: 'model' }
  const third = { ...sample, provider: 'other' }
  const input = structuredClone(sample)
  const saving = service.set(input)
  input.options.context = 'standard'
  await saving
  service.list()[0].options.context = 'standard'
  assert.deepEqual(service.list(), [sample])
  await service.set(second)
  await service.set(third)
  const replacement = { provider: sample.provider, model: sample.model, options: {} }
  await service.set(replacement)
  await service.reset(second.provider, second.model)
  await service.reset(second.provider, second.model)
  await dispose()
  assert.equal(unit.closed, true)
  const restored = await open(t, records)
  assert.deepEqual(restored.service.list(), [replacement, third])
})

test('treats colon-delimited base IDs as opaque even when they resemble variants', async t => {
  const { service } = await open(t)
  const models = ['family:latest', 'family:long', 'family:options-v1:abc']
  for (const model of models) await service.set({ ...sample, model })
  await service.reset(sample.provider, 'family:long')
  assert.deepEqual(service.list().map(item => item.model), ['family:latest', 'family:options-v1:abc'])
})

test('invalid input cannot overwrite or delete a committed preference', async t => {
  const { service } = await open(t)
  await service.set(sample)
  for (const patch of [
    { provider: '' }, { provider: 'x'.repeat(129) }, { model: 'a\nb' }, { model: 'x'.repeat(513) },
    { model: ' model' },
    { options: null }, { options: [] }, { options: { speed: true } }, { options: { speed: '' } },
    { options: { ['__proto__']: 'bad' } }, { options: { constructor: 'bad' } },
    { options: { ['x'.repeat(65)]: 'ok' } }, { options: { speed: 'x'.repeat(129) } },
    { options: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v'])) },
    { reasoningEffort: 'x'.repeat(65) }, { reasoningEffort: null }, { unknown: 'field' },
  ]) await assert.rejects(service.set({ ...sample, ...patch }), /Invalid model preference/)
  await assert.rejects(service.reset(' ', sample.model), /Invalid model preference key/)
  await assert.rejects(service.reset(sample.provider, ''), /Invalid model preference key/)
  assert.deepEqual(service.list(), [sample])
})

test('rejects invalid stored data without discarding user preferences', async t => {
  await assert.rejects(open(t, { bad: { ...sample, options: [] } }), { code: 'invalid-record' })
  await assert.rejects(open(t, { wrongKey: sample }), /Invalid stored model preferences/)
})

test('failed writes do not publish or block later writes', async t => {
  const { service, unit } = await open(t)
  const save = unit.putRecord
  unit.putRecord = async () => { throw new Error('write rejected') }
  await assert.rejects(service.set(sample), /write rejected/)
  assert.deepEqual(service.list(), [])
  unit.putRecord = save
  await service.set(sample)
  assert.deepEqual(service.list(), [sample])
})

test('enforces capacity across concurrent writes while allowing replacements and resets', async t => {
  const { service } = await open(t)
  const save = i => service.set({ ...sample, model: `m${i}` })
  const results = await Promise.allSettled(Array.from({ length: 257 }, (_, i) => save(i)))
  assert.equal(service.list().length, 256)
  assert.match(results[256].reason.message, /limit reached/)
  await save(0)
  await Promise.all([service.reset(sample.provider, 'm0'), save(256)])
  assert.equal(service.list().length, 256)
  assert.ok(service.list().some(item => item.model === 'm256'))
})
