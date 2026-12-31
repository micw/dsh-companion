import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { ModelPreference } from './types.js'

const id = (limit: number) => z.string().min(1).max(limit).regex(/^[^\s\p{Cc}\p{Cs}]+$/u)
export const identity = z.strictObject({
  provider: id(128),
  model: id(512),
})

// Check raw keys before record decoding can discard a reserved property.
const options = z.custom<Record<string, string>>(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Object.keys(value)
  return keys.length <= 16 && keys.every(key => !['__proto__', 'constructor', 'prototype'].includes(key))
}).pipe(z.record(id(64), id(128)))

export const preferenceSchema = identity.extend({
  options,
  reasoningEffort: id(64).optional(),
}).transform(({ provider, model, options, reasoningEffort }): ModelPreference =>
  reasoningEffort === undefined ? { provider, model, options } : { provider, model, options, reasoningEffort })

/** User choices are authoritative: do not discard invalid records as disposable cache data. */
export const modelPreferencesDomainSpec = defineDomain({
  name: 'dsh_companion_model_preferences',
  version: 1,
  tables: { preferences: domainTable<string, ModelPreference>(preferenceSchema) },
})
