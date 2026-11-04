/** Validated OpenAI-compatible catalogs and immutable request generations. */
import type { TensorXModelPricing } from './accounting.js';
import { TENSORX_REASONING_PROFILES, tensorxReasoningModel } from './tensorxReasoning.js';
import type { TensorXReasoningProfile } from './tensorxReasoning.js';
import type { Model } from '@earendil-works/pi-ai';
import { CompanionProviderId } from '@dsh-companion/provider-catalog';
import type { CompanionProviderCatalogView } from '@dsh-companion/provider-catalog';
import type { OpenAICompatiblePiAiLimits } from './adapter.js';
export const OPENAI_COMPATIBLE_PROVIDER = CompanionProviderId('openai-compatible');
export const DEFAULT_OPENAI_COMPATIBLE_API_BASE_URL = '';
export type Protocol = 'openai-completions' | 'openai-responses';
export interface ExplicitModel {
  id: string;
  name?: string;
  contextWindow: number;
  maxTokens: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  pricing?: TensorXModelPricing;
  tensorxReasoning?: TensorXReasoningProfile;
  quantization?: string;
}
export interface OpenAICompatibleCatalog {
  data: ExplicitModel[];
  fetchedAt?: number;
}
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
function text(v: unknown, max: number): v is string { return typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/u.test(v); }
export function decodeExplicitModels(value: unknown, maximum = 100): ExplicitModel[] {
  if(!Array.isArray(value) || value.length === 0 || value.length > maximum)
    throw new Error('models must contain 1–100 entries');
  const ids = new Set<string>();
  return value.map(v => {
    if(typeof v !== 'object' || v === null || Array.isArray(v))
      throw new Error('Invalid model metadata');
    const s = v as Record<string, unknown>;
    if(Object.keys(s).some(k => !['id', 'name', 'contextWindow', 'maxTokens', 'reasoning', 'input'].includes(k)) || !text(s.id, 300) || ids.has(s.id) || (s.name !== undefined && !text(s.name, 100)) || !positive(s.contextWindow) || !positive(s.maxTokens) || s.maxTokens > s.contextWindow || (s.reasoning !== undefined && typeof s.reasoning !== 'boolean') || (s.input !== undefined && (!Array.isArray(s.input) || s.input.length === 0 || new Set(s.input).size !== s.input.length || s.input.some(x => x !== 'text' && x !== 'image'))))
      throw new Error('Invalid model metadata');
    ids.add(s.id);
    return { id: s.id, contextWindow: s.contextWindow, maxTokens: s.maxTokens, ...(s.name === undefined ? {} : { name: s.name as string }), ...(s.reasoning === undefined ? {} : { reasoning: s.reasoning as boolean }), ...(s.input === undefined ? {} : { input: [...s.input as ('text' | 'image')[]] }) };
  });
}
export function decodeOpenAICompatibleWireCatalog(value: unknown): OpenAICompatibleCatalog {
  if(typeof value !== 'object' || value === null || !('data' in value) || !Array.isArray(value.data) || value.data.length > 10000)
    throw new Error('Invalid model catalog');
  const rows = value.data.map(v => {
    if(typeof v !== 'object' || v === null || !text(v.id, 300))
      throw new Error('Invalid model catalog');
    return {
      id: v.id,
      ...(text(v.name, 100) ? { name: v.name } : {}),
      contextWindow: 32768,
      maxTokens: 4096,
      reasoning: false,
      input: ['text'] as ('text' | 'image')[],
    };
  });
  if(new Set(rows.map(r => r.id)).size !== rows.length)
    throw new Error('Duplicate model catalog entry');
  return { data: rows };
}
/** Decode a normalized, provider-owned persisted catalog without reinterpreting wire fields. */
export function decodeOpenAICompatibleCatalog(value: unknown): OpenAICompatibleCatalog {
  if (typeof value !== 'object' || value === null || !('data' in value) || !Array.isArray(value.data)) {
    throw new Error('Invalid normalized model catalog');
  }
  const data = decodeExplicitModels(value.data.map(row => {
    if (typeof row !== 'object' || row === null) return row;
    const { pricing, tensorxReasoning, quantization, ...metadata } = row;
    return metadata;
  }), 10000);
  for (const [index, row] of value.data.entries()) {
    if (typeof row === 'object' && row !== null) {
      if ('tensorxReasoning' in row && row.tensorxReasoning !== undefined) {
        if (!TENSORX_REASONING_PROFILES.includes(row.tensorxReasoning as TensorXReasoningProfile)) throw new Error('Invalid TensorX reasoning profile');
        data[index]!.tensorxReasoning = row.tensorxReasoning as TensorXReasoningProfile;
      }
      if ('quantization' in row && row.quantization !== undefined) {
        if (!text(row.quantization, 64)) throw new Error('Invalid model quantization');
        data[index]!.quantization = row.quantization;
      }
    }
    if (typeof row !== 'object' || row === null || !('pricing' in row) || row.pricing === undefined) continue;
    const p = row.pricing;
    if (typeof p !== 'object' || p === null || p.source !== 'tensorx-model-info' || p.currency !== 'USD'
      || Object.keys(p).some(key => !['source', 'currency', 'input', 'output', 'cacheRead', 'cacheWrite'].includes(key))
      || ['input', 'output', 'cacheRead', 'cacheWrite'].some(key => p[key] !== undefined && (typeof p[key] !== 'number' || !Number.isFinite(p[key]) || p[key] < 0))) throw new Error('Invalid normalized model pricing');
    data[index]!.pricing = { ...p };
  }
  const fetchedAt = 'fetchedAt' in value ? value.fetchedAt : undefined;
  if (fetchedAt !== undefined && (typeof fetchedAt !== 'number' || !Number.isSafeInteger(fetchedAt) || fetchedAt < 0)) throw new Error('Invalid catalog timestamp');
  return { data, ...(fetchedAt === undefined ? {} : { fetchedAt: fetchedAt as number }) };
}
export class OpenAICompatibleCatalogGeneration {
  readonly models: readonly Model<Protocol>[];
  readonly payload: OpenAICompatibleCatalog;
  constructor(payload: OpenAICompatibleCatalog, provider: string, baseURL: string, readonly protocol: Protocol, readonly apiKey: string, readonly limits: OpenAICompatiblePiAiLimits) {
    this.payload = { ...payload, data: payload.data.map(model => Object.freeze({ ...model, ...(model.pricing === undefined ? {} : { pricing: Object.freeze({ ...model.pricing }) }) })) };
    Object.freeze(this.payload.data);
    Object.freeze(this.payload);
    this.models = Object.freeze(this.payload.data.map(s => Object.freeze({ ...(s.tensorxReasoning === undefined || protocol !== 'openai-completions' ? {} : tensorxReasoningModel(s.tensorxReasoning)), id: s.id, name: s.name ?? s.id, api: protocol, provider, baseUrl: baseURL, reasoning: s.reasoning ?? false, input: s.input ?? ['text'] as ('text' | 'image')[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: s.contextWindow, maxTokens: s.maxTokens })));
  }
}
export function projectOpenAICompatibleCatalog(payload: OpenAICompatibleCatalog): CompanionProviderCatalogView {
  return { provider: OPENAI_COMPATIBLE_PROVIDER, models: payload.data.map(s => ({ id: s.id, name: s.name ?? s.id, hidden: false, ...(s.quantization === undefined ? {} : { description: `Quantization: ${s.quantization.toUpperCase()}` }), inputModalities: s.input ?? ['text'], context: { default: s.contextWindow, maximum: s.contextWindow } })) };
}
