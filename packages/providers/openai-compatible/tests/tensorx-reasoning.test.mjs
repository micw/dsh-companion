import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenAICompatibleAdapter } from '../lib/adapter.js';
import { OpenAICompatibleCatalogGeneration } from '../lib/catalog.js';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { tensorxReasoningModel, tensorxReasoningPayload } from '../lib/tensorxReasoning.js';
import { normalizeTensorXCatalog } from '../lib/tensorx.js';
import { decodeOpenAICompatibleCatalog, projectOpenAICompatibleCatalog } from '../lib/catalog.js';

for (const [profile, level, kwargs, effort] of [
  ['deepseek-v4', 'high', { thinking: true }, 'high'],
  ['deepseek-v4', 'xhigh', { thinking: true }, 'max'],
  ['deepseek-v4', undefined, { thinking: false }, undefined],
  ['glm-5.3', 'low', { enable_thinking: true }, 'low'],
  ['glm-5.3', undefined, { enable_thinking: false }, undefined],
  ['glm-5.2', 'xhigh', { enable_thinking: true }, 'max'],
  ['glm-toggle', 'high', { enable_thinking: true }, undefined],
  ['minimax-m3', 'high', { thinking_mode: 'enabled' }, undefined],
  ['minimax-m3', undefined, { thinking_mode: 'disabled' }, undefined],
  ['kimi', 'high', undefined, undefined],
  ['qwen-3.8', 'xhigh', undefined, 'xhigh'],
  ['qwen-3.8', 'medium', undefined, 'medium'],
]) test(`maintained SDK serializes ${profile} ${level ?? 'off'}`, async () => {
  let body;
  const model = { id: 'fixture', name: 'Fixture', provider: 'tensorx', api: 'openai-completions', baseUrl: 'https://invalid.example/v1', reasoning: true, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...tensorxReasoningModel(profile) };
  const events = openAICompletionsApi().streamSimple(model, { messages: [{ role: 'user', content: 'Hi', timestamp: 0 }] }, {
    apiKey: 'fixture', reasoning: level,
    onPayload: payload => tensorxReasoningPayload(profile, level, payload),
    fetch: async (_url, init) => { body = JSON.parse(init.body); return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); },
  });
  for await (const _event of events) { /* Drain SDK stream. */ }
  assert.ok(body);
  assert.deepEqual(body.chat_template_kwargs, kwargs);
  assert.equal(body.reasoning_effort, effort);
  assert.equal(body.thinking, undefined);
});

test('actual PiAiAdapter normalizes persisted DeepSeek medium for direct and prepared calls', async t => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const limits = { streamIdleTimeoutMs: 5000, maxRequestImageBytes: 1048576, requestImagePixelBudget: 1048576, requestImageMaxBytes: 1048576 };
  const generation = new OpenAICompatibleCatalogGeneration({ data: [{ id: 'deepseek/deepseek-v4.1-flash', contextWindow: 32768, maxTokens: 4096, reasoning: true, tensorxReasoning: 'deepseek-v4' }] }, 'tensorx', 'https://invalid.example/v1', 'openai-completions', 'fixture', limits);
  const adapter = new OpenAICompatibleAdapter({ provider: 'tensorx', generation: async () => generation, limits: () => limits });
  const model = await adapter.resolveModel('tensorx', generation.models[0].id);
  assert.ok(model.reasoning);
  const request = { provider: 'tensorx', model: generation.models[0].id, reasoningEffort: 'medium', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };
  for await (const _ of adapter.stream(request)) {}
  const prepared = await adapter.prepareCall(request.provider, request.model);
  for await (const _ of prepared.stream(request)) {}
  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.deepEqual(body.chat_template_kwargs, { thinking: true });
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.thinking, undefined);
  }
});

test('known policies and consistent bounded quantization survive normalized persistence', () => {
  const id = 'deepseek/deepseek-v4.1-flash';
  const row = { model_name: id, model_info: { supports_reasoning: true, quantization: 'fp8' } };
  const catalog = normalizeTensorXCatalog({ data: [{ id }, { id: 'unknown' }] }, { data: [row, row, { model_name: 'unknown', model_info: { supports_reasoning: true } }] });
  assert.equal(catalog.data[0].tensorxReasoning, 'deepseek-v4');
  assert.equal(catalog.data[1].reasoning, false);
  assert.deepEqual(decodeOpenAICompatibleCatalog(catalog), catalog);
  assert.equal(projectOpenAICompatibleCatalog(catalog).models[0].description, 'Quantization: FP8');
  const conflicting = normalizeTensorXCatalog({ data: [{ id }] }, { data: [row, { ...row, model_info: { supports_reasoning: true, quantization: 'int4' } }] });
  assert.equal(conflicting.data[0].quantization, undefined);
});
