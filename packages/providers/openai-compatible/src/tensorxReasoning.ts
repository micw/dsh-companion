/** TensorX policies from https://docs.tensorx.ai/api-reference/reasoning.md.
 * These are provider-owned discovery metadata, never user model overrides. */
import type { Model, ThinkingLevelMap } from '@earendil-works/pi-ai';

export const TENSORX_REASONING_PROFILES = ['deepseek-v4', 'glm-5.3', 'glm-5.2', 'glm-toggle', 'minimax-m3', 'kimi', 'qwen-3.8'] as const;
export type TensorXReasoningProfile = typeof TENSORX_REASONING_PROFILES[number];
export function tensorxReasoningProfile(id: string): TensorXReasoningProfile | undefined {
  const name = id.toLowerCase().split('/').at(-1)!;
  if (/^deepseek-v4(?:[.-]|$)/u.test(name)) return 'deepseek-v4';
  if (/^glm-5\.3(?:-|$)/u.test(name)) return 'glm-5.3';
  if (/^glm-5\.2(?:-|$)/u.test(name)) return 'glm-5.2';
  if (/^glm-(?:5\.1|5-turbo)(?:-|$)/u.test(name)) return 'glm-toggle';
  if (/^minimax-m3(?:-|$)/u.test(name)) return 'minimax-m3';
  if (/^kimi-k2\.7-code(?:-|$)/u.test(name)) return 'kimi';
  if (/^qwen3\.8(?:-|$)/u.test(name)) return 'qwen-3.8';
  return undefined;
}
export function tensorxReasoningModel(profile: TensorXReasoningProfile): Pick<Model<'openai-completions'>, 'compat' | 'thinkingLevelMap'> {
  const thinkingLevelMap: ThinkingLevelMap = { off: 'none', minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
  const compat: NonNullable<Model<'openai-completions'>['compat']> = { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', thinkingFormat: 'chat-template', supportsReasoningEffort: false };
  if (profile === 'deepseek-v4' || profile === 'glm-5.2' || profile === 'glm-5.3') {
    thinkingLevelMap.high = 'high'; thinkingLevelMap.xhigh = 'max';
    if (profile === 'glm-5.3') thinkingLevelMap.low = 'low';
    compat.chatTemplateKwargs = { [profile === 'deepseek-v4' ? 'thinking' : 'enable_thinking']: { $var: 'thinking.enabled' } };
  } else if (profile === 'glm-toggle') {
    thinkingLevelMap.high = 'enabled';
    compat.chatTemplateKwargs = { enable_thinking: { $var: 'thinking.enabled' } };
  } else if (profile === 'minimax-m3') {
    thinkingLevelMap.off = 'disabled'; thinkingLevelMap.high = 'enabled';
    compat.chatTemplateKwargs = { thinking_mode: { $var: 'thinking.effort' } };
  } else if (profile === 'kimi') {
    thinkingLevelMap.off = null; thinkingLevelMap.high = 'enabled';
  } else {
    thinkingLevelMap.off = null; thinkingLevelMap.low = 'low'; thinkingLevelMap.medium = 'medium'; thinkingLevelMap.xhigh = 'xhigh';
    compat.thinkingFormat = 'openai'; compat.supportsReasoningEffort = true;
  }
  return { thinkingLevelMap, compat };
}
/** SDK chat-template compat currently does not emit top-level effort alongside kwargs.
 * Use its public payload hook for this one field; SDK still owns the request and stream. */
export function tensorxReasoningPayload(profile: TensorXReasoningProfile, effort: string | undefined, payload: unknown): void {
  if (!['deepseek-v4', 'glm-5.2', 'glm-5.3'].includes(profile) || typeof payload !== 'object' || payload === null) return;
  const map = tensorxReasoningModel(profile).thinkingLevelMap!;
  const mapped = effort === undefined ? undefined : map[effort as keyof ThinkingLevelMap];
  if (typeof mapped === 'string') Object.assign(payload, { reasoning_effort: mapped });
}
