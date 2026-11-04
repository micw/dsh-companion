/** TensorX discovery uses authenticated availability, never deployment metadata alone. */
import { decodeOpenAICompatibleWireCatalog } from './catalog.js';
import type { ExplicitModel, OpenAICompatibleCatalog } from './catalog.js';

const MAX_ROWS = 10000;
const MAX_BYTES = 4 * 1024 * 1024;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** Missing or conflicting deployment flags cannot enable a model capability. */
export function normalizeTensorXCatalog(models: unknown, info?: unknown): OpenAICompatibleCatalog {
  const catalog = decodeOpenAICompatibleWireCatalog(models);
  if(info === undefined)
    return catalog;
  if(!record(info) || !Array.isArray(info.data) || info.data.length > MAX_ROWS)
    throw new Error('Invalid TensorX model metadata');
  const available = new Set(catalog.data.map(model => model.id));
  const deployments = new Map<string, RecordValue[]>();
  for(const row of info.data) {
    if(!record(row) || typeof row.model_name !== 'string' || !record(row.model_info))
      throw new Error('Invalid TensorX model metadata');
    if(!available.has(row.model_name))
      continue;
    const entries = deployments.get(row.model_name) ?? [];
    entries.push(row.model_info);
    deployments.set(row.model_name, entries);
  }
  return { data: catalog.data.map(model => {
    const rows = deployments.get(model.id);
    if(rows === undefined)
      return model;
    // A missing limit must not inherit a larger limit from another backend.
    const minimum = (key: string, fallback: number): number => Math.min(...rows.map(row => positive(row[key]) ? row[key] as number : fallback));
    const contextWindow = minimum('max_input_tokens', model.contextWindow);
    const maxTokens = Math.min(contextWindow, minimum('max_output_tokens', model.maxTokens));
    // Pricing fields have no documented currency/unit contract in the metadata API.
    // Do not manufacture USD prices from similarly named LiteLLM fields.
    return {
      ...model,
      contextWindow,
      maxTokens,
      reasoning: rows.every(row => row.supports_reasoning === true),
      input: rows.every(row => row.supports_vision === true) ? ['text', 'image'] : ['text'],
    } satisfies ExplicitModel;
  }) };
}

/** Metadata-only client. Authentication and response bodies never enter diagnostics. */
export class TensorXClient {
  readonly apiKey: string;
  constructor(private readonly options: {
    baseURL: string;
    apiKey: string;
    models: ExplicitModel[] | undefined;
  }) {
    this.apiKey = options.apiKey;
  }

  async models(signal?: AbortSignal): Promise<OpenAICompatibleCatalog> {
    if(this.apiKey.trim() === '')
      throw new Error('TensorX requires an API key');
    const timeout = AbortSignal.timeout(30000);
    const boundedSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const models = await this.request('models', boundedSignal);
    const info = await this.request('model/info', boundedSignal, true);
    return normalizeTensorXCatalog(models, info);
  }

  private async request(path: string, signal: AbortSignal, optional = false): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.options.baseURL.replace(/\/+$/u, '')}/${path}`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        redirect: 'error',
        signal,
      });
    }
    catch {
      throw new Error('TensorX model discovery failed');
    }
    if(!response.ok) {
      try { await response.body?.cancel(); } catch { /* Keep diagnostics neutral. */ }
      // Only an explicitly unsupported metadata endpoint permits basic discovery.
      if(optional && [404, 405, 501].includes(response.status))
        return undefined;
      throw new Error(`TensorX model discovery failed (HTTP ${response.status})`);
    }
    const reader = response.body?.getReader();
    if(reader === undefined)
      throw new Error('Invalid TensorX model catalog');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for(;;) {
        const result = await reader.read();
        if(result.done)
          break;
        size += result.value.byteLength;
        if(size > MAX_BYTES)
          throw new Error('Catalog too large');
        chunks.push(result.value);
      }
    }
    catch {
      try { await reader.cancel(); } catch { /* Keep diagnostics neutral. */ }
      throw new Error('Unable to read TensorX model catalog');
    }
    finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    }
    catch {
      throw new Error('Invalid TensorX model catalog JSON');
    }
  }
}
