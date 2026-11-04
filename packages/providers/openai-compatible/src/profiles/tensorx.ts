/** Native TensorX profile; its catalog engine joins model discovery with model metadata. */
import { createProfilePlugin } from '../plugin.js'
import { TensorXClient } from '../tensorx.js'
export const { name, Config, inject, apply } = createProfilePlugin({
  id: 'tensorx', displayName: 'TensorX', settingsNamespace: 'dsh-companion-provider-tensorx',
  defaultBaseURL: 'https://api.tensorx.ai/v1', defaultProtocol: 'openai-completions',
  defaultCatalogTtlMs: 3_600_000,
  allowedProtocols: ['openai-completions'],
  allowModelOverrides: false, credentialRequired: true, createClient: options => new TensorXClient(options),
})
