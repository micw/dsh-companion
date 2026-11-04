/** Native OpenAI profile with Responses as its default protocol. */
import { createProfilePlugin } from '../plugin.js'
import { OpenAIClient } from '../openai.js'
export const { name, Config, inject, apply } = createProfilePlugin({
  id: 'openai', displayName: 'OpenAI', settingsNamespace: 'dsh-companion-provider-openai',
  defaultBaseURL: 'https://api.openai.com/v1', defaultProtocol: 'openai-responses',
  allowModelOverrides: false, credentialRequired: true, createClient: options => new OpenAIClient(options),
})
