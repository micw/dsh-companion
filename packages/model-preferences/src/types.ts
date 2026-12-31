/** A complete override for a provider's base model, not an encoded selection ID. */
export interface ModelPreference {
  provider: string
  model: string
  options: Record<string, string>
  reasoningEffort?: string
}
