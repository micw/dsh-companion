/** Narrow, secret-free OpenAI-compatible endpoint configuration. */
export type CompatibleProtocol = 'openai-completions' | 'openai-responses'
export interface ModelOverride {
  readonly id: string
  readonly name?: string
  readonly contextWindow: number
  readonly maxTokens: number
  readonly reasoning?: boolean
  readonly input?: readonly ('text' | 'image')[]
}
export interface CompatibleConfig {
  readonly protocol: CompatibleProtocol
  readonly models?: readonly ModelOverride[]
}
/** Reject unknown fields and unbounded or ambiguous model metadata before RPC. */
export function parseCompatibleConfig(protocol: unknown, models: unknown): CompatibleConfig {
  if (protocol !== 'openai-completions' && protocol !== 'openai-responses') throw new Error('Invalid protocol')
  const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max
  const positive = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
  if (!Array.isArray(models) || models.length > 100) throw new Error('Invalid model overrides')
  const ids = new Set<string>()
  for (const model of models) {
    if (model === null || typeof model !== 'object' || Array.isArray(model)
      || Object.keys(model).some(key => !['id', 'name', 'contextWindow', 'maxTokens', 'reasoning', 'input'].includes(key))
      || !text(model.id, 300) || model.id !== model.id.trim() || ids.has(model.id)
      || (model.name !== undefined && !text(model.name, 100))
      || !positive(model.contextWindow) || !positive(model.maxTokens) || model.maxTokens > model.contextWindow
      || (model.reasoning !== undefined && typeof model.reasoning !== 'boolean')
      || (model.input !== undefined && (!Array.isArray(model.input) || model.input.length < 1 || model.input.length > 2
        || new Set(model.input).size !== model.input.length || model.input.some((v: unknown) => v !== 'text' && v !== 'image')))) throw new Error('Invalid model overrides')
    ids.add(model.id)
  }
  return { protocol, models: models as ModelOverride[] }
}

/** Finite presentation defaults; family identity remains owned by DSH. */
export function endpointProfile(family: string | undefined): { readonly label: string; readonly baseURL: string; readonly protocol: CompatibleProtocol; readonly protocols: readonly CompatibleProtocol[] } | undefined {
  if (family === 'openai-compatible') return { label: 'Custom', baseURL: '', protocol: 'openai-completions', protocols: ['openai-completions', 'openai-responses'] }
  if (family === 'openai') return { label: 'OpenAI', baseURL: 'https://api.openai.com/v1', protocol: 'openai-responses', protocols: ['openai-completions', 'openai-responses'] }
  if (family === 'tensorx') return { label: 'TensorX', baseURL: 'https://api.tensorx.ai/v1', protocol: 'openai-completions', protocols: ['openai-completions'] }
  return undefined
}
export function parseProfileConfig(family: string, protocol: unknown, models: unknown): CompatibleConfig {
  const profile = endpointProfile(family)
  if (!profile) throw new Error('Endpoint configuration requires an endpoint profile')
  if (family !== 'openai-compatible' && models !== undefined) throw new Error('This profile uses model discovery only')
  const config = family === 'openai-compatible'
    ? parseCompatibleConfig(protocol ?? profile.protocol, models ?? [])
    : { protocol: protocol ?? profile.protocol }
  if (config.protocol !== 'openai-completions' && config.protocol !== 'openai-responses') throw new Error('Invalid protocol')
  if (!profile.protocols.includes(config.protocol)) throw new Error('Protocol is not supported by this profile')
  return { protocol: config.protocol, ...('models' in config ? { models: config.models } : {}) }
}
