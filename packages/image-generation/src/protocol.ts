/** Secret-free image settings exchanged with Companion clients. */
export interface ImageRouteInfo {
  id: string
  displayName: string
  accountProvider: string
  model: 'gpt-image-2'
  operations: readonly ('generate' | 'edit')[]
}
export interface ImageSnapshot { routes: ImageRouteInfo[]; enabledRoutes: string[] }
export type ImageCommand = { kind: 'list' } | { kind: 'configure'; routes: string[] }

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid image settings data')
  return value as Record<string, unknown>
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) throw new Error('Invalid image settings identity')
  return value
}
function identities(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error('Invalid image route selection')
  const ids = value.map(text)
  if (new Set(ids).size !== ids.length) throw new Error('Image routes must be unique')
  return ids
}
/** Validate image settings commands received across a Remote boundary. */
export function decodeImageCommand(value: unknown): ImageCommand {
  const input = object(value, ['kind', 'routes'])
  if (input.kind === 'list' && !Object.hasOwn(input, 'routes')) return { kind: 'list' }
  if (input.kind === 'configure') return { kind: 'configure', routes: identities(input.routes) }
  throw new Error('Invalid image settings command')
}
/** Validate secret-free route metadata before exposing it to client code. */
export function decodeImageSnapshot(value: unknown): ImageSnapshot {
  const input = object(value, ['routes', 'enabledRoutes'])
  if (!Array.isArray(input.routes) || input.routes.length > 32) throw new Error('Invalid image route metadata')
  const routes = input.routes.map(value => {
    const route = object(value, ['id', 'displayName', 'accountProvider', 'model', 'operations'])
    if (route.model !== 'gpt-image-2' || !Array.isArray(route.operations) || route.operations.length < 1 || route.operations.length > 2
      || route.operations.some(operation => operation !== 'generate' && operation !== 'edit')
      || new Set(route.operations).size !== route.operations.length) throw new Error('Invalid image route capabilities')
    return { id: text(route.id), displayName: text(route.displayName), accountProvider: text(route.accountProvider),
      model: 'gpt-image-2' as const, operations: route.operations as ('generate' | 'edit')[] }
  })
  if (new Set(routes.map(route => route.id)).size !== routes.length) throw new Error('Duplicate image routes')
  // Persisted selections may retain IDs of temporarily absent/disabled instances.
  return { routes, enabledRoutes: identities(input.enabledRoutes) }
}
