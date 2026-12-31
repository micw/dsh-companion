/** OpenAICompatible adapter that delegates request conversion and streaming to DSH's public PiAiAdapter. */

import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { tensorxReasoningPayload } from './tensorxReasoning.js'
import { estimateTensorXAccounting } from './accounting.js'
import type { TensorXModelPricing } from './accounting.js'
import type { Usage } from '@earendil-works/pi-ai'
import type { AuthContext, CredentialStore, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, LlmError, ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { OPENAI_COMPATIBLE_PROVIDER, OpenAICompatibleCatalogGeneration } from './catalog.js'

/** Adapter-owned request bounds required by PiAiAdapter's resolved profile. */
export interface OpenAICompatiblePiAiLimits {
  readonly streamIdleTimeoutMs: number
  readonly maxRequestImages: number
  readonly imageOffloadCountQuantum: number
  readonly maxRequestImageBytes: number
  readonly requestImageBudgetCount?: number
  readonly requestImageMaxDimension?: number
  readonly requestImagePixelBudget: number
  readonly requestImageMaxBytes: number
}

/** Dependencies for the OpenAICompatible-to-PiAiAdapter bridge. */
export interface OpenAICompatibleAdapterOptions {
  /** Stable DSH provider route owned by this adapter instance. */
  readonly provider?: string
  /** Editable display name or a live resolver projected without changing the route. */
  readonly displayName?: string | (() => string)
  /** Resolve and freeze one immutable catalog generation for an operation. */
  readonly generation: (signal?: AbortSignal) => Promise<OpenAICompatibleCatalogGeneration>
  /** Resolve the OpenAICompatible API key without exposing it to catalog or UI state. */
  /** Provider-owned retry policy captured by the DSH route registration. */
  readonly retryPolicy?: () => ResolvedRetryPolicy
  /** Request/image bounds passed unchanged to PiAiAdapter. */
  readonly limits: () => OpenAICompatiblePiAiLimits
  /** Resolve DSH's durable attachment store for image-capable requests. */
  readonly resolveAttachments?: () => AttachmentStore | undefined
  /** Model-policy decision made before model resolution or provider I/O. */
  readonly modelEnabled?: (provider: string, model: string) => boolean
}

/** Dedicated OpenAICompatible route over DSH's canonical pi-ai data plane. */
export class OpenAICompatibleAdapter extends LlmAdapter {
  private readonly adapters = new WeakMap<OpenAICompatibleCatalogGeneration, PiAiAdapter>()

  constructor(private readonly options: OpenAICompatibleAdapterOptions) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    this.owned(provider)
    return { id: provider, name: this.displayName }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    this.owned(provider)
    return this.options.retryPolicy?.()
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    this.owned(provider)
    const generation = await this.options.generation()
    const models = await this.adapter(generation).listModels(provider)
    return models.filter(model => this.enabled(provider, model.id))
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    this.owned(provider)
    this.allowed(provider, model)
    const generation = await this.options.generation(signal)
    return this.adapter(generation).resolveModel(provider, model, signal)
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    this.owned(provider)
    this.allowed(provider, model)
    const generation = await this.options.generation(signal)
    // Older sessions selected generic levels before TensorX published its model policy.
    // TensorX rejects medium on DeepSeek V4.1; retain the selection and use standard depth.
    const prepared = await this.adapter(generation).prepareCall(provider, model, signal)
    const profile = generation.payload.data.find(entry => entry.id === model)?.tensorxReasoning
    return profile !== 'deepseek-v4' ? prepared : { ...prepared, stream: request => prepared.stream({ ...request, ...(['minimal', 'low', 'medium'].includes(request.reasoningEffort ?? '') ? { reasoningEffort: ReasoningEffortId('high') } : {}) }) }
  }

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.owned(request.provider)
    this.allowed(request.provider, request.model)
    const generation = await this.options.generation(request.signal)
    const profile = generation.payload.data.find(entry => entry.id === request.model)?.tensorxReasoning
    yield* this.adapter(generation).stream(profile === 'deepseek-v4' && ['minimal', 'low', 'medium'].includes(request.reasoningEffort ?? '') ? { ...request, reasoningEffort: ReasoningEffortId('high') } : request)
  }

  private adapter(generation: OpenAICompatibleCatalogGeneration): PiAiAdapter {
    const current = this.adapters.get(generation)
    if(current !== undefined) return current
    const base = generation.protocol === 'openai-completions' ? openAICompletionsApi() : openAIResponsesApi()
    const limits = generation.limits
    const prices = new Map(generation.payload.data.map(model => [model.id, model.pricing]))
    const usagePrices = new WeakMap<Usage, TensorXModelPricing>()
    const provider: Provider = {
      id: this.provider,
      name: this.displayName,
      auth: { apiKey: { name: 'Endpoint credential', resolve: () => Promise.resolve({ auth: { apiKey: generation.apiKey || 'dsh-local-no-auth' }, source: 'endpoint' }) } },
      getModels: () => generation.models,
      stream: (model, context, options) => base.stream(model, context, { ...options, fetch: generation.apiKey === '' ? unauthenticatedFetch : endpointFetch }),
      streamSimple: (model, context, options) => {
        const reasoningProfile = generation.payload.data.find(entry => entry.id === model.id)?.tensorxReasoning
        const events = base.streamSimple(model, context, { ...options, fetch: generation.apiKey === '' ? unauthenticatedFetch : endpointFetch,
          ...(reasoningProfile === undefined ? {} : { onPayload: async (payload, selectedModel) => {
            const transformed = await options?.onPayload?.(payload, selectedModel)
            const result = transformed ?? payload
            tensorxReasoningPayload(reasoningProfile, options?.reasoning, result)
            return result
          } }),
        })
        const pricing = prices.get(model.id)
        if (pricing === undefined) return events
        const output = createAssistantMessageEventStream()
        void (async () => {
          try {
            for await (const event of events) {
              const usage = event.type === 'done' ? event.message.usage : event.type === 'error' ? event.error.usage : undefined
              // SDK default zeros do not establish that the response reported usage.
              if (usage !== undefined && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some(tokens => tokens > 0))
                usagePrices.set(usage, pricing)
              output.push(event)
            }
          } finally { output.end() }
        })().catch(() => { /* PiAiAdapter handles a missing terminal event. */ })
        return output
      },
    }
    const profile: ResolvedPiAiProviderProfile = {
      provider: this.provider,
      displayName: this.displayName,
      streamIdleTimeoutMs: limits.streamIdleTimeoutMs,
      maxRequestImages: limits.maxRequestImages,
      imageOffloadCountQuantum: limits.imageOffloadCountQuantum,
      maxRequestImageBytes: limits.maxRequestImageBytes,
      requestImagePixelBudget: limits.requestImagePixelBudget,
      requestImageBudgetCount: limits.requestImageBudgetCount ?? 20,
      ...limits.requestImageMaxDimension === undefined ? {} : { requestImageMaxDimension: limits.requestImageMaxDimension },
      maxImageBytes: limits.requestImageMaxBytes,
      retryPolicy: this.options.retryPolicy?.() ?? resolveRetryPolicy(undefined, 'OpenAICompatible retry policy'),
      configuredMaxTokens: new Map(),
      modelErrors: new Map(),
      piProvider: provider,
    }
    const profiles = new Map([[this.provider, profile]])
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      mapAccounting: usage => estimateTensorXAccounting(usage, usagePrices.get(usage)),
      resolveApiKey: () => Promise.resolve(generation.apiKey || 'dsh-local-no-auth'),
      auth: EMPTY_AUTH,
      ...this.options.resolveAttachments === undefined ? {} : {
        resolveAttachments: this.options.resolveAttachments,
      },
    })
    this.adapters.set(generation, adapter)
    return adapter
  }

  private owned(provider: string): void {
    if(provider !== this.provider) {
      throw new LlmError(`OpenAICompatible adapter does not own ${provider}`, 'NO_ADAPTER')
    }
  }

  private get provider(): string {
    return this.options.provider ?? OPENAI_COMPATIBLE_PROVIDER
  }

  private get displayName(): string {
    return typeof this.options.displayName === 'function'
      ? this.options.displayName()
      : this.options.displayName ?? 'OpenAICompatible'
  }

  private enabled(provider: string, model: string): boolean {
    return this.options.modelEnabled?.(provider, model) ?? true
  }

  private allowed(provider: string, model: string): void {
    if(!this.enabled(provider, model)) {
      throw LlmError.fromFailure({ message: `Provider ${provider} model ${model} is disabled`, code: 'MODEL_DISABLED' })
    }
  }
}

const EMPTY_CREDENTIALS: CredentialStore = {
  read: () => Promise.resolve(undefined),
  list: () => Promise.resolve([]),
  modify: (_provider, operation) => operation(undefined),
  delete: () => Promise.resolve(),
}
const EMPTY_CONTEXT: AuthContext = {
  env: () => Promise.resolve(undefined),
  fileExists: () => Promise.resolve(false),
}
const EMPTY_AUTH = { credentials: EMPTY_CREDENTIALS, authContext: EMPTY_CONTEXT }

/** Keep no-auth endpoints independent of ambient credentials and SDK placeholder keys. */
const unauthenticatedFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  headers.delete('authorization')
  return fetch(input, { ...init, headers, redirect: 'error' })
}

const endpointFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })
