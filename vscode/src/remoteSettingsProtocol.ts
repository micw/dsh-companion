/** Strict, bounded Remote settings messages. Never expose parse errors containing credentials. */
import { z } from 'zod';
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const remoteSettingsCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('load') }),
  z.strictObject({ kind: z.literal('save'), revision, enabled: z.boolean(),
    gatewayUrl: z.string().max(2048).regex(/^[^\r\n\0]*$/u),
    displayName: z.string().trim().max(120),
    token: z.string().min(32).max(512).regex(/^[^\s\0]+$/u).optional() }),
  z.strictObject({ kind: z.literal('disconnect'), revision }),
]);
const request = z.strictObject({ type: z.literal('remoteSettingsRequest'), requestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), command: remoteSettingsCommandSchema });
export type RemoteSettingsCommand = z.infer<typeof remoteSettingsCommandSchema>;
export function parseRemoteSettingsRequest(value: unknown): z.infer<typeof request> | undefined {
  const parsed = request.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
