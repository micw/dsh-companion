/** Metadata-only endpoint client. Error bodies and authorization are never surfaced. */
import { decodeOpenAICompatibleWireCatalog } from './catalog.js';
import type { ExplicitModel } from './catalog.js';
export class OpenAICompatibleClient {
  readonly apiKey: string;
  constructor(private readonly options: {
    baseURL: string;
    apiKey: string;
    models: ExplicitModel[] | undefined;
  }) { this.apiKey = options.apiKey; }
  async models(signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(30000);
    let response: Response;
    try {
      response = await fetch(`${this.options.baseURL}/models`, { headers: this.apiKey === '' ? {} : { Authorization: `Bearer ${this.apiKey}` }, signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]), redirect: 'error' });
    }
    catch(error) {
      if(signal?.aborted)
        throw signal.reason;
      throw new Error('Endpoint model discovery failed');
    }
    if(!response.ok) {
      await response.body?.cancel();
      if([404, 405, 501].includes(response.status) && this.options.models !== undefined)
        return { data: this.options.models };
      throw new Error(`Endpoint model discovery failed (HTTP ${response.status})`);
    }
    const reader = response.body?.getReader();
    if(reader === undefined)
      throw new Error('Invalid model catalog');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for(;;) {
        const r = await reader.read();
        if(r.done)
          break;
        size += r.value.length;
        if(size > 4 * 1024 * 1024)
          throw new Error('Model catalog exceeds size limit');
        chunks.push(r.value);
      }
    }
    catch(error) {
      await reader.cancel();
      throw new Error('Unable to read model catalog');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    catch(error) {
      throw new Error('Invalid model catalog JSON');
    }
    const catalog = decodeOpenAICompatibleWireCatalog(raw);
    if(this.options.models !== undefined)
      return { data: this.options.models };
    return catalog;
  }
}
