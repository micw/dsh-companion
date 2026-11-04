import { z } from 'zod'

export const TOKEN_REFERENCE = 'DSH_COMPANION_REMOTE_GATEWAY_TOKEN'
export const gatewayUrlSchema = z.string().max(2048).refine(value => {
  if (value === '') return true
  try {
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
      && (!url.port || (Number(url.port) >= 1 && Number(url.port) <= 65535))
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      && url.href === value
  } catch { return false }
}, 'Use a canonical HTTPS URL or local HTTP URL')
export const displayNameSchema = z.string().max(120).refine(value => !/[\p{C}<>]/u.test(value), 'Use a plain display name')
export const tokenSchema = z.string().min(32).max(512).regex(/^\S+$/u)
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const commandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('load') }).strict(),
  z.object({ kind: z.literal('save'), revision, enabled: z.boolean(), gatewayUrl: gatewayUrlSchema, displayName: displayNameSchema, token: tokenSchema.optional() }).strict(),
  z.object({ kind: z.literal('disconnect'), revision }).strict(),
])
export const snapshotSchema = z.object({ revision, enabled: z.boolean(), gatewayUrl: gatewayUrlSchema, displayName: displayNameSchema,
  runtimeId: z.string().max(128), tokenConfigured: z.boolean(), tokenWritable: z.boolean(),
  state: z.enum(['disabled', 'waiting-runtime', 'connecting', 'connected', 'retrying', 'error']) }).strict()
export type RemoteCommand = z.infer<typeof commandSchema>
export type RemoteSnapshot = z.infer<typeof snapshotSchema>
export function decodeRemoteCommand(value: unknown): RemoteCommand {
  const result = commandSchema.safeParse(value)
  if (!result.success) throw new Error('Invalid remote access command')
  return result.data
}
export function decodeRemoteSnapshot(value: unknown): RemoteSnapshot { return snapshotSchema.parse(value) }
