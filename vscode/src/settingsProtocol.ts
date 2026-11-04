/** Bounded Settings-editor messages; passwords are accepted only on explicit save. */
import { z } from 'zod';
import { commandSchema } from '@dsh-companion/web-search/protocol';
import { decodeImageCommand } from '@dsh-companion/image-generation/protocol';
const imageCommand = z.unknown().transform((value, ctx) => {
  try { return decodeImageCommand(value); }
  catch { ctx.addIssue({ code: 'custom', message: 'Invalid image settings command' }); return z.NEVER; }
});
const id = z.string().min(1).max(300);
const name = z.string().trim().min(1).max(100);
const revision = z.number().int().nonnegative();
const apiKey = z.string().max(4096).regex(/^[^\r\n\0]+$/u).optional();
const baseURL = z.string().max(4096).optional();
export const compatibleProtocolSchema = z.enum(['openai-completions', 'openai-responses']);
export const modelOverridesSchema = z.array(z.strictObject({
  id: z.string().trim().min(1).max(300), name: name.optional(),
  contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  maxTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  reasoning: z.boolean().optional(),
  input: z.array(z.enum(['text', 'image'])).min(1).max(2).refine(v => new Set(v).size === v.length).optional(),
}).refine(v => v.maxTokens <= v.contextWindow)).max(100).refine(v => new Set(v.map(m => m.id)).size === v.length);
export type CompatibleProtocol = z.infer<typeof compatibleProtocolSchema>;
export type CompatibleModelOverride = z.infer<typeof modelOverridesSchema>[number];
const compatibleFields = { protocol: compatibleProtocolSchema.optional(), modelOverrides: modelOverridesSchema.optional() };
const operation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('load') }),
  z.strictObject({ kind: z.literal('status') }),
  z.strictObject({ kind: z.literal('images'), command: imageCommand }),
  z.strictObject({ kind: z.literal('search'), command: commandSchema }),
  z.strictObject({ kind: z.literal('saveProvider'), provider: id, revision, enabled: z.boolean(), displayName: name.optional(), baseURL, apiKey, ...compatibleFields, test: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('createProvider'), family: id, displayName: name, enabled: z.boolean(), baseURL, apiKey, ...compatibleFields }),
  z.strictObject({ kind: z.literal('deleteProvider'), family: id, instance: id, provider: id, displayName: name }),
  z.strictObject({ kind: z.literal('models'), provider: id, models: z.array(id).min(1).max(1000).refine(values => new Set(values).size === values.length), enabled: z.boolean(), revision }),
]).refine(value => value.kind !== 'createProvider'
  || ((value.protocol === undefined && value.modelOverrides === undefined) || ['openai-compatible', 'openai', 'tensorx'].includes(value.family))
    && (value.modelOverrides === undefined || value.family === 'openai-compatible')
    && !(value.family === 'tensorx' && value.protocol === 'openai-responses'));
const request = z.strictObject({ type: z.literal('settingsRequest'), requestId: z.number().int().positive(), operation });
export type SettingsRequest = z.infer<typeof request>;
/** Invalid messages return no parsed request and never quote submitted values. */
export function parseSettingsRequest(value: unknown): SettingsRequest | undefined {
  const parsed = request.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
