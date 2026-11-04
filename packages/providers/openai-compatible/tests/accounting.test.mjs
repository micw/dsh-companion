import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateTensorXAccounting } from '../lib/accounting.js';
import { normalizeTensorXCatalog } from '../lib/tensorx.js';
import { decodeExplicitModels, decodeOpenAICompatibleCatalog, OpenAICompatibleCatalogGeneration } from '../lib/catalog.js';

const pricing = { source: 'tensorx-model-info', currency: 'USD', input: 5e-7, output: 1.5e-6, cacheRead: 1.25e-7 };
const usage = { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 0 };
const nanos = (u, p = pricing) => estimateTensorXAccounting(u, p)?.costs[0].amount.nanos;

test('exact decimal TensorX estimates count uncached input and cache reads separately', () => {
  const result = estimateTensorXAccounting(usage, pricing);
  assert.deepEqual(result, { scope: 'call', costs: [{ kind: 'estimated', source: 'tensorx-model-info', amount: { currency: 'USD', nanos: 2125000000 } }] });
  assert.equal(nanos(usage, { ...pricing, input: 4e-7, output: 2.4e-6, cacheRead: 1e-7 }), 2900000000);
  assert.equal(nanos({ input: 0, output: 0, cacheRead: 1, cacheWrite: 0 }), 125);
  assert.equal(nanos({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, { ...pricing, input: 5e-10 }), 1);
  assert.equal(nanos({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, { ...pricing, input: 4e-10, output: 4e-10 }), 1);
  assert.equal(nanos({ ...usage, input: 9999999 }), 6624999500);
});

test('unknown used rates never become free or fall back to input pricing', () => {
  assert.equal(estimateTensorXAccounting(usage, undefined), undefined);
  assert.equal(nanos(usage, { ...pricing, cacheRead: undefined }), undefined);
  assert.equal(nanos({ ...usage, cacheWrite: 1 }), undefined);
  assert.equal(nanos({ ...usage, input: -1 }), undefined);
  assert.equal(nanos({ ...usage, output: 1.5 }), undefined);
  for (const value of [-1, Infinity, NaN, '0.1']) assert.equal(nanos(usage, { ...pricing, input: value }), undefined);
  assert.equal(nanos(usage, { ...pricing, input: 0, output: 0, cacheRead: 0 }), 0);
  assert.equal(nanos({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, { source: 'tensorx-model-info', currency: 'USD', input: 5e-7 }), 500);
  assert.equal(nanos(usage, { ...pricing, input: Number.MAX_VALUE }), undefined);
});

test('normalized pricing survives restore but cannot be supplied as explicit model override', () => {
  const model = { id: 'm', contextWindow: 32768, maxTokens: 4096, pricing };
  const restored = decodeOpenAICompatibleCatalog({ fetchedAt: 123, data: [model] });
  assert.deepEqual(restored, { fetchedAt: 123, data: [model] });
  assert.notEqual(restored.data[0].pricing, pricing);
  assert.throws(() => decodeExplicitModels([model]), /Invalid/);
  assert.throws(() => decodeOpenAICompatibleCatalog({ data: [{ ...model, pricing: { ...pricing, input: -1 } }] }), /Invalid/);
  const generation = new OpenAICompatibleCatalogGeneration(restored, 'tensorx-test', 'http://localhost', 'openai-completions', 'key', {});
  restored.data[0].pricing.input = 10;
  assert.equal(generation.payload.data[0].pricing.input, 5e-7);
  assert.ok(Object.isFrozen(generation.payload.data[0].pricing));
});

test('deployment prices require agreement including explicit zero and every backend', () => {
  const normalize = rows => normalizeTensorXCatalog({ data: [{ id: 'm' }] }, { data: rows.map(model_info => ({ model_name: 'm', model_info })) }).data[0].pricing;
  assert.equal(normalize([{ input_cost_per_token: 0 }, { input_cost_per_token: 0 }]).input, 0);
  assert.equal(normalize([{ input_cost_per_token: 0 }, {}]), undefined);
  assert.equal(normalize([{ input_cost_per_token: 1 }, { input_cost_per_token: 2 }]), undefined);
  assert.equal(normalize([{ input_cost_per_token: '0.5' }]), undefined);
});
