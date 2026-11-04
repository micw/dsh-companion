import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TensorXClient, normalizeTensorXCatalog } from '../lib/tensorx.js';

const models = { object: 'list', data: [{ id: 'chat', object: 'model', created: 1, owned_by: 'tensorx' }, { id: 'basic' }] };
const metadata = (rows) => ({ data: rows.map(([model_name, model_info]) => ({ model_name, model_info })) });
const rich = { mode: 'chat', max_input_tokens: 128000, max_output_tokens: 16000, supports_reasoning: true, supports_vision: true, supports_function_calling: true, input_cost_per_token: 0.000001, output_cost_per_token: 0.000003 };

function mockFetch(t, responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    const next = responses.shift();
    if(next instanceof Error) throw next;
    return next;
  });
  return calls;
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const client = (overrides = {}) => new TensorXClient({ baseURL: 'https://api.tensorx.ai/v1/', apiKey: 'test-only-secret', models: undefined, ...overrides });

test('joins only available IDs and accepts identical deployment pool entries', () => {
  const result = normalizeTensorXCatalog(models, metadata([['chat', rich], ['chat', rich], ['unavailable', rich]]));
  assert.deepEqual(result.data.map(row => row.id), ['chat', 'basic']);
  assert.deepEqual(result.data[0], { id: 'chat', contextWindow: 128000, maxTokens: 16000, reasoning: false, input: ['text', 'image'], pricing: { source: 'tensorx-model-info', currency: 'USD', input: 0.000001, output: 0.000003 } });
  assert.equal(result.data[1].reasoning, false);
  assert.equal('price' in result.data[0], false);
  assert.equal('cost' in result.data[0], false);
});

test('conflicting and absent backend capabilities remain conservative', () => {
  const result = normalizeTensorXCatalog(models, metadata([
    ['chat', rich],
    ['chat', { max_input_tokens: 64000, max_output_tokens: 8000, supports_reasoning: false }],
  ])).data[0];
  assert.equal(result.contextWindow, 64000);
  assert.equal(result.maxTokens, 8000);
  assert.equal(result.reasoning, false);
  assert.deepEqual(result.input, ['text']);
  const missing = normalizeTensorXCatalog(models, metadata([['chat', rich], ['chat', {}]])).data[0];
  assert.equal(missing.contextWindow, 32768);
  assert.equal(missing.maxTokens, 4096);
  assert.equal(missing.reasoning, false);
});

test('rejects malformed, oversized and duplicate catalogs with neutral errors', () => {
  assert.throws(() => normalizeTensorXCatalog({ data: [{ id: 'chat' }, { id: 'chat' }] }), /Duplicate/);
  assert.throws(() => normalizeTensorXCatalog(models, { data: [null] }), /Invalid TensorX/);
  assert.throws(() => normalizeTensorXCatalog(models, { data: Array(10001).fill({}) }), /Invalid TensorX/);
  assert.throws(() => normalizeTensorXCatalog({ data: Array(10001).fill({ id: 'chat' }) }), /Invalid/);
});

test('authenticates both bounded requests and ignores obsolete explicit overrides', async (t) => {
  const calls = mockFetch(t, [json(models), json(metadata([['chat', rich]]))]);
  const override = { id: 'chat', contextWindow: 1000, maxTokens: 500, reasoning: false };
  const result = await client({ models: [override, { id: 'not-available', contextWindow: 1000, maxTokens: 500 }] }).models();
  assert.deepEqual(result.data[0], normalizeTensorXCatalog(models, metadata([['chat', rich]])).data[0]);
  assert.deepEqual(result.data.map(row => row.id), ['chat', 'basic']);
  assert.deepEqual(calls.map(call => call.url), ['https://api.tensorx.ai/v1/models', 'https://api.tensorx.ai/v1/model/info']);
  for(const call of calls) {
    assert.equal(call.options.headers.Authorization, 'Bearer test-only-secret');
    assert.equal(call.options.redirect, 'error');
    assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test('requires credentials before any request', async (t) => {
  const calls = mockFetch(t, []);
  await assert.rejects(client({ apiKey: '' }).models(), /requires an API key/);
  assert.equal(calls.length, 0);
});

for(const status of [401, 403, 429, 500]) {
  test(`metadata HTTP ${status} fails without echoing response bodies or secrets`, async (t) => {
    mockFetch(t, [json(models), new Response('test-only-secret private diagnostic', { status })]);
    await assert.rejects(client().models(), { message: `TensorX model discovery failed (HTTP ${status})` });
  });
}
for(const status of [404, 405, 501]) {
  test(`unsupported metadata HTTP ${status} permits conservative discovery`, async (t) => {
    mockFetch(t, [json(models), new Response('', { status })]);
    const result = await client().models();
    assert.equal(result.data[0].reasoning, false);
    assert.deepEqual(result.data[0].input, ['text']);
  });
}

test('availability auth failures never fall back to explicit models', async (t) => {
  const calls = mockFetch(t, [new Response('test-only-secret', { status: 401 })]);
  await assert.rejects(client({ models: [{ id: 'chat', contextWindow: 100, maxTokens: 50 }] }).models(), /HTTP 401/);
  assert.equal(calls.length, 1);
});

test('network, redirect and JSON failures do not expose request details', async (t) => {
  mockFetch(t, [new Error('test-only-secret https://private.example')]);
  await assert.rejects(client().models(), { message: 'TensorX model discovery failed' });
});

test('malformed JSON and oversized response bodies fail safely', async (t) => {
  mockFetch(t, [new Response('{test-only-secret')]);
  await assert.rejects(client().models(), { message: 'Invalid TensorX model catalog JSON' });
  t.mock.restoreAll();
  mockFetch(t, [new Response(' '.repeat(4 * 1024 * 1024 + 1))]);
  await assert.rejects(client().models(), { message: 'Unable to read TensorX model catalog' });
});

test('caller cancellation reaches fetch without leaking the cancellation reason', async (t) => {
  const controller = new AbortController();
  controller.abort(new Error('test-only-secret'));
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.signal.aborted, true);
    throw options.signal.reason;
  });
  await assert.rejects(client().models(controller.signal), { message: 'TensorX model discovery failed' });
});
