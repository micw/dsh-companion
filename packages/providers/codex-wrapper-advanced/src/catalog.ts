/** Immutable projection of one validated wrapper catalog into DSH model metadata. */

import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmResolvedModelInfo, ModelModality } from '@deepseek-ai/dsh-llm'
import { CompanionProviderId } from '@dsh-companion/provider-catalog'
import type { CompanionProviderCatalogView, CompanionProviderModel } from '@dsh-companion/provider-catalog'
import type { CodexWireCatalog, CodexWireModel, CodexWireModelOptions } from './wire/types.js'
import { parseCodexWireCatalog } from './wire/validation.js'

/** Stable DSH provider route owned by this integration. */
export const CODEX_WRAPPER_ADVANCED_PROVIDER = CompanionProviderId('codex-wrapper-advanced')

/** Models whose wrapper-declared maximum is exposed as a second DSH budget choice. */
const LONG_CONTEXT_MODELS: ReadonlySet<string> = new Set(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol'])

interface OptionMetadata {
  readonly options?: NonNullable<CodexWireModel['options']>
  readonly optionSelections?: readonly { readonly model: string; readonly values: CodexWireModelOptions }[]
}

interface ModelSelection {
  readonly id: string
  readonly name: string
  readonly contextWindow: number | undefined
  readonly policyModel: string
  readonly baseModel?: string
  readonly wireOptions?: CodexWireModelOptions
  readonly catalogHidden?: true
}

/** One exact DSH model projection and the model identifier sent on the wire. */
interface ProjectedModel {
  readonly info: LlmResolvedModelInfo & OptionMetadata
  readonly wireModel: string
  readonly hidden: boolean
  readonly selection: ModelSelection
}

/**
 * One immutable wrapper catalog generation. Catalog refresh publishes a new
 * instance instead of mutating one a prepared DSH call may still hold.
 */
export class CodexCatalogGeneration {
  private readonly models: ReadonlyMap<string, ProjectedModel>
  private readonly advertised: readonly (LlmModelInfo & { readonly catalogHidden?: boolean })[]

  /** Build one complete generation from an already validated wrapper response. */
  constructor(catalog: CodexWireCatalog, private readonly provider: string = CODEX_WRAPPER_ADVANCED_PROVIDER) {
    const models = new Map<string, ProjectedModel>()
    const explicitIds = new Set(catalog.models.map(model => model.id))
    for (const model of baseModels(catalog)) {
      const { selections, metadata } = projectSelections(model, explicitIds)
      for (const selection of selections) {
        this.add(models, model, selection, selection.id === model.id ? metadata : {})
      }
    }
    this.models = models
    this.advertised = Object.freeze([...models.values()]
      .filter(model => !model.hidden)
      .map(model => Object.freeze({
        provider: model.info.provider,
        id: model.info.id,
        name: model.info.name,
        ...model.selection.catalogHidden ? { catalogHidden: true } : {},
        ...model.info.description === undefined ? {} : { description: model.info.description },
        ...model.info.inputModalities === undefined ? {} : { inputModalities: model.info.inputModalities },
      })))
    Object.freeze(this)
  }

  /** Models shown by ordinary DSH selectors, in wrapper order. */
  listModels(): readonly (LlmModelInfo & { readonly catalogHidden?: boolean })[] {
    return this.advertised
  }

  /** Resolve complete DSH metadata for an exact base, hidden, or long-budget model id. */
  resolveModel(model: string): LlmResolvedModelInfo & OptionMetadata {
    return this.lookup(model).info
  }

  /** Resolve the wrapper-facing model identifier for an exact DSH model id. */
  wireModel(model: string): string {
    return this.lookup(model).wireModel
  }

  /** Resolve the options captured with the same generation as the model. */
  wireOptions(model: string): CodexWireModelOptions | undefined {
    return this.lookup(model).selection.wireOptions
  }

  /** Extra controls inherit the preexisting base or explicit long-choice policy. */
  policyModel(model: string): string {
    return this.lookup(model).selection.policyModel
  }

  baseModel(model: string): string {
    return this.lookup(model).selection.baseModel ?? model
  }

  private lookup(model: string): ProjectedModel {
    const projected = this.models.get(model)
    if (projected === undefined) {
      throw new LlmError(
        `Codex Wrapper Advanced catalog has no model ${JSON.stringify(model)}`,
        'UNKNOWN_MODEL',
      )
    }
    return projected
  }

  private add(
    models: Map<string, ProjectedModel>,
    source: CodexWireModel,
    selection: ModelSelection,
    metadata: OptionMetadata,
  ): void {
    const { id, name, contextWindow } = selection
    if (models.has(id)) {
      throw new LlmError(
        `Codex Wrapper Advanced catalog projection produced duplicate model id ${JSON.stringify(id)}`,
        'INVALID_CATALOG',
      )
    }
    const inputModalities = projectModalities(source)
    const levels = selectableReasoningLevels(source)
    const efforts = levels.map(level => ({
      id: ReasoningEffortId(level),
      name: effortName(level),
    }))
    const defaultEffort = source.reasoning.default !== undefined
      && levels.includes(source.reasoning.default)
      ? ReasoningEffortId(source.reasoning.default)
      : undefined
    const info: LlmResolvedModelInfo & OptionMetadata = Object.freeze({
      provider: this.provider,
      id,
      name,
      ...metadata,
      ...source.description === undefined ? {} : { description: source.description },
      inputModalities: Object.freeze(inputModalities),
      ...contextWindow === undefined ? {} : { context: Object.freeze({ contextWindow }) },
      ...efforts.length === 0
        ? {}
        : {
          reasoning: Object.freeze({
            efforts: Object.freeze(efforts.map(effort => Object.freeze(effort))),
            ...defaultEffort === undefined ? {} : { defaultEffort },
          }),
        },
    })
    models.set(id, Object.freeze({ info, wireModel: source.model, hidden: source.hidden, selection }))
  }
}

/** Project one validated wrapper payload for generic Companion settings clients. */
export function projectCompanionCatalog(catalog: CodexWireCatalog): CompanionProviderCatalogView {
  const models: CompanionProviderModel[] = []
  const explicitIds = new Set(catalog.models.map(model => model.id))
  for (const model of baseModels(catalog)) {
    const { selections, metadata } = projectSelections(model, explicitIds)
    for (const selection of selections) {
      if (!selection.catalogHidden) {
        models.push(companionModel(selection, model, selection.id === model.id ? metadata : {}))
      }
    }
  }
  return { provider: CODEX_WRAPPER_ADVANCED_PROVIDER, models }
}

/** Validate a normalized catalog payload restored from the generic LKG domain. */
export function decodeCodexCatalogPayload(value: unknown): CodexWireCatalog {
  if (!isRecord(value) || !Array.isArray(value.models)) {
    throw new LlmError('Stored Codex Wrapper Advanced catalog must contain a models array', 'INVALID_CATALOG')
  }
  return parseCodexWireCatalog({
    models: value.models.map((candidate) => {
      if (!isRecord(candidate) || !isRecord(candidate.reasoning)) return candidate
      return {
        id: candidate.id,
        model: candidate.model,
        display_name: candidate.displayName,
        description: candidate.description ?? null,
        hidden: candidate.hidden,
        input_modalities: candidate.inputModalities,
        default_context_length: candidate.defaultContextLength ?? null,
        max_context_length: candidate.maxContextLength ?? null,
        ...candidate.options === undefined ? {} : {
          model_options: Array.isArray(candidate.options) ? candidate.options.map(option =>
            isRecord(option) ? { ...option, default_value: option.defaultValue } : option) : candidate.options,
        },
        reasoning: {
          levels: candidate.reasoning.levels,
          default: candidate.reasoning.default ?? null,
          summary_supported: candidate.reasoning.summarySupported,
        },
      }
    }),
  })
}

function companionModel(
  selection: ModelSelection,
  source: CodexWireModel,
  metadata: OptionMetadata,
): CompanionProviderModel {
  const levels = selectableReasoningLevels(source)
  return {
    id: selection.id,
    name: selection.name,
    ...metadata,
    ...source.description === undefined ? {} : { description: source.description },
    hidden: source.hidden,
    inputModalities: projectModalities(source),
    context: {
      ...selection.contextWindow === undefined ? {} : { default: selection.contextWindow },
      ...source.maxContextLength === undefined ? {} : { maximum: source.maxContextLength },
    },
    reasoning: {
      efforts: levels,
      ...source.reasoning.default === undefined
        || !levels.includes(source.reasoning.default)
        ? {}
        : { defaultEffort: source.reasoning.default },
      summarySupported: source.reasoning.summarySupported,
    },
  }
}

function baseModels(catalog: CodexWireCatalog): readonly CodexWireModel[] {
  // The wrapper retains these rows for older clients. The base row governs the
  // wire model, options, and metadata whenever it advertises Long explicitly.
  const aliases = new Set(catalog.models.filter(hasLongOption).map(model => `${model.id}:long`))
  return catalog.models.filter(model => model.options !== undefined || !aliases.has(model.id))
}

function hasLongOption(model: CodexWireModel): boolean {
  return model.options?.some(option => option.id === 'context' && option.values.some(value => value.id === 'long')) ?? false
}

function projectSelections(source: CodexWireModel, explicitIds: ReadonlySet<string>): { selections: ModelSelection[]; metadata: OptionMetadata } {
  const base = {
    id: source.id,
    name: source.displayName,
    contextWindow: source.defaultContextLength,
    policyModel: source.id,
  }
  const longId = `${source.id}:long`
  if (source.options === undefined) {
    // Older wrappers never accepted model_options. Keep their existing budget-only selection.
    const legacyLong = LONG_CONTEXT_MODELS.has(source.id) && !explicitIds.has(longId) && source.maxContextLength !== undefined
      && source.defaultContextLength !== undefined && source.maxContextLength > source.defaultContextLength
      ? [{ id: longId, policyModel: longId, name: `${source.displayName} (Long context)`, contextWindow: source.maxContextLength }]
      : []
    return { selections: [base, ...legacyLong], metadata: {} }
  }
  const options = Object.freeze(source.options.map(option => Object.freeze({
    ...option,
    values: Object.freeze(option.values.map(value => Object.freeze({ ...value }))),
  })))
  const combinations = options.reduce<Array<Array<readonly [string, string]>>>(
    (rows, option) => rows.flatMap(row => option.values.map(value => [...row, [option.id, value.id] as const])), [[]],
  )
  const selections: ModelSelection[] = []
  const optionSelections = combinations.map((entries) => {
    const values: CodexWireModelOptions = Object.freeze(Object.fromEntries(entries))
    // Encode sorted ids, never display labels or array positions, to keep persisted selections stable.
    const changed = entries.filter(([id, value]) => options.find(option => option.id === id)?.defaultValue !== value)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const long = values.context === 'long'
    const contextWindow = long ? source.maxContextLength : source.defaultContextLength
    const id = changed.length === 0 ? source.id
      : changed.length === 1 && changed[0]?.[0] === 'context' && long ? longId
      : `${source.id}:options-v1:${Buffer.from(JSON.stringify(changed)).toString('base64url')}`
    const names = changed.map(([optionId, valueId]) => optionId === 'context' && valueId === 'long' ? 'Long context'
      : options.find(option => option.id === optionId)?.values.find(value => value.id === valueId)?.name)
    const selection: ModelSelection = changed.length === 0 ? { ...base, contextWindow } : {
      id,
      name: `${source.displayName} (${names.join(', ')})`,
      contextWindow,
      policyModel: long && LONG_CONTEXT_MODELS.has(source.id) ? longId : source.id,
      baseModel: source.id,
      wireOptions: Object.freeze(Object.fromEntries(changed)),
      catalogHidden: true,
    }
    selections.push(selection)
    return Object.freeze({ model: id, values })
  })
  selections.sort((a, b) => a.id === source.id ? -1 : b.id === source.id ? 1 : 0)
  return { selections, metadata: { options, optionSelections: Object.freeze(optionSelections) } }
}

function selectableReasoningLevels(model: CodexWireModel): string[] {
  // Older wrapper releases advertise `none` for GPT-6.1 Sol, but its backend rejects it.
  return model.id === 'gpt-6.1-sol'
    ? model.reasoning.levels.filter(level => level !== 'none')
    : [...model.reasoning.levels]
}

/** Advertise only capabilities this text/image wire integration can transport. */
function projectModalities(model: CodexWireModel): ModelModality[] {
  const supported: ModelModality[] = []
  for (const modality of model.inputModalities) {
    if (modality === 'text' || modality === 'image') {
      supported.push(modality)
    } else if (modality !== 'audio') {
      // Audio is known upstream metadata, not a supported wire input. Keep unknown
      // future modalities fail-closed rather than silently claiming compatibility.
      throw new LlmError(
        `Codex Wrapper Advanced model ${JSON.stringify(model.id)} reports unsupported input modality ${JSON.stringify(modality)}`,
        'INVALID_CATALOG',
      )
    }
  }
  if (supported.length === 0) {
    throw new LlmError(
      `Codex Wrapper Advanced model ${JSON.stringify(model.id)} has no supported input modalities (text or image)`,
      'INVALID_CATALOG',
    )
  }
  return supported
}

function effortName(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
