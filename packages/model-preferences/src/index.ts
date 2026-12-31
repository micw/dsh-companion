import { Context, Service } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { identity, modelPreferencesDomainSpec, preferenceSchema } from './spec.js'
import type { ModelPreference } from './types.js'

export { modelPreferencesDomainSpec } from './spec.js'
export type { ModelPreference } from './types.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    companionModelPreferences: CompanionModelPreferences
  }
}

const MAX_PREFERENCES = 256

function keyOf({ provider, model }: Pick<ModelPreference, 'provider' | 'model'>): string {
  return JSON.stringify([provider, model])
}

/** Durable, user-selected overrides shared by clients of one DSH storage domain. */
export class CompanionModelPreferences extends TypertRemoteService {
  static inject = ['storageDomain']
  private table!: KvTable<string, ModelPreference>
  private pending = Promise.resolve()

  constructor(ctx: Context) {
    super(ctx, 'companionModelPreferences')
  }

  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(modelPreferencesDomainSpec)
    this.ctx.effect(() => async () => {
      await this.pending
      await domain.close()
    }, 'companionModelPreferences.domainClose')
    this.table = domain.table('preferences')
    if (this.table.size > MAX_PREFERENCES || [...this.table.entries()].some(([key, value]) => key !== keyOf(value))) {
      throw new Error('Invalid stored model preferences')
    }
  }

  /** Return detached copies of the committed records. */
  @Remote('list')
  list(): ModelPreference[] {
    return Array.from(this.table.entries(), ([, value]) => structuredClone(value))
  }

  /** Replace the entire override for one provider and base model. */
  @Remote('set')
  async set(preference: ModelPreference): Promise<void> {
    const parsed = preferenceSchema.safeParse(preference)
    if (!parsed.success) throw new Error('Invalid model preference')
    const key = keyOf(parsed.data)
    await this.write(async () => {
      if (this.table.size >= MAX_PREFERENCES && this.table.get(key) === undefined) {
        throw new Error('Model preference limit reached')
      }
      await this.table.put(key, parsed.data)
    })
  }

  /** Remove one override; an absent key already has the desired state. */
  @Remote('reset')
  async reset(provider: string, model: string): Promise<void> {
    const parsed = identity.safeParse({ provider, model })
    if (!parsed.success) throw new Error('Invalid model preference key')
    await this.write(async () => { await this.table.delete(keyOf(parsed.data)) })
  }

  // Include the capacity check in write ordering, not just the domain mutation.
  private write(operation: () => Promise<void>): Promise<void> {
    const result = this.pending.then(operation)
    this.pending = result.catch(() => undefined)
    return result
  }
}

export default CompanionModelPreferences
