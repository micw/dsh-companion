/** Official OpenAI discovery enriched by the installed, maintained Pi model registry. */
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { OpenAICompatibleClient } from './client.js'
import { decodeOpenAICompatibleCatalog } from './catalog.js'
import type { ExplicitModel } from './catalog.js'

export class OpenAIClient extends OpenAICompatibleClient {
  constructor(profileOptions: { baseURL: string; apiKey: string; models: ExplicitModel[] | undefined }) {
    super({ ...profileOptions, models: undefined })
  }
  override async models(signal?: AbortSignal): Promise<unknown> {
    const catalog = decodeOpenAICompatibleCatalog(await super.models(signal))
    const known = new Map(openaiProvider().getModels().map(model => [model.id, model]))
    return { data: catalog.data.map(row => {
      const model = known.get(row.id)
      if (model === undefined) return row
      return { id: row.id, name: model.name, contextWindow: model.contextWindow,
        maxTokens: model.maxTokens, reasoning: model.reasoning, input: [...model.input] } satisfies ExplicitModel
    }) }
  }
}
