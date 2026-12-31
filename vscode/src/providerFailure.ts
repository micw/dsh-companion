import type { SettingsRequest } from './settingsProtocol';

/** A successful write and a failed follow-up must not look like a rejected write. */
export class ProviderFollowUpError extends Error {
  constructor(readonly phase: 'refresh' | 'test', cause: unknown) {
    super(`Provider ${phase} failed after write`, { cause });
  }
}

// Some DSH versions flatten provider exceptions to gateway/internal. Match known
// shapes only. Never return arbitrary exception text, URLs, response bodies or IDs.
function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const match = /^([\w/-]+): (.*)$/su.exec(message);
  const code = match?.[1], detail = match?.[2] ?? message;
  if (/^dsh: warning: \d+ entr(?:y|ies) did not activate\b/u.test(detail)) {
    return 'A plugin failed to activate during profile reload. Check the runtime configuration.';
  }
  const http = /^(?:OpenRouter (\/key|\/models) failed with HTTP |(?:Endpoint|TensorX) model discovery failed \(HTTP |(?:Claude|Codex) Wrapper Advanced answered HTTP )([45]\d\d)\b/u.exec(detail);
  if (http) {
    const step = http[1] === '/key' ? 'Key check' : http[1] || detail.includes('model discovery') ? 'Model discovery' : 'Provider request';
    const hint = ({ '401': 'Check the API key.', '403': 'Check access permissions.', '402': 'Check the available budget.',
      '404': 'Check the API root URL.', '429': 'Check rate limits and quota.' } as Record<string, string>)[http[2]!];
    return `${step} returned HTTP ${http[2]}.${hint ? ` ${hint}` : ''}`;
  }
  if (code === 'PROVIDER_INSTANCE_LIMIT' || /reached its instance limit$/u.test(detail)) return 'The provider instance limit has been reached.';
  if (code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL' || code === 'AUTH'
    || /requires a credential|credential is not configured|API key is required|API key resolved from/u.test(detail)) return 'Check the API key and enter it again.';
  if (code === 'INVALID_CONFIG' || /baseURL|API root|Invalid URL|display name|protocol is not supported/iu.test(detail)) return 'Check the provider name, endpoint URL and configuration.';
  if (code === 'INVALID_CATALOG' || /^(?:OpenRouter (?:model|catalog)|.* returned an empty model catalog|DSH returned an invalid provider catalog)/u.test(detail)) return 'The model catalog is empty or has an unsupported format.';
  if (/^OpenRouter (?:key |BYOK |include_byok|free-model |free-tier |daily |weekly |monthly )/u.test(detail)) return 'The OpenRouter key status has an unsupported format.';
  if (code === 'NO_PROVIDER_INSTANCE' || code === 'NO_PROVIDER_FAMILY' || /provider (?:instance|family) (?:is unavailable|does not exist)/u.test(detail)) return 'The provider is no longer available. Reload Settings.';
  if (/changed since it was read/u.test(detail)) return 'Settings changed since they were loaded. Reload Settings before editing.';
  if (/\b(?:EACCES|EPERM|EROFS)\b/u.test(detail)) return 'Check write permissions for the runtime profile and credential store.';
  if (/\b(?:ENOSPC|EDQUOT)\b/u.test(detail)) return 'Check free space and the runtime storage quota.';
  if (code === 'NO_CREDENTIAL_STORE') return 'The credential store is unavailable.';
  if (code === 'TRANSPORT' || /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|request failed|Connection changed/u.test(detail)) return 'Check connectivity to the runtime and provider endpoint.';
  if (code === 'gateway/internal') return 'The runtime reported an internal error (gateway/internal).';
  return 'The runtime did not provide a recognized reason.';
}

/** Only fixed labels and validated HTTP status numbers may cross into the Webview. */
export function settingsFailureText(kind: SettingsRequest['operation']['kind'], error: unknown): string {
  const action = { createProvider: 'Adding the provider', saveProvider: 'Saving the provider',
    deleteProvider: 'Removing the provider', models: 'Updating model selection', load: 'Loading Settings',
    search: 'Updating web search', status: 'Loading search status', images: 'Accessing image settings' }[kind];
  if (error instanceof ProviderFollowUpError) {
    const result = kind === 'deleteProvider' ? 'Provider removed' : kind === 'models' ? 'Model selection saved' : 'Provider saved';
    const step = error.phase === 'test' ? 'connection test' : 'refresh';
    return `${result}, but the ${step} failed. ${reason(error.cause)} Reopen Settings to check the saved state.`;
  }
  return `${action} failed. ${reason(error)}${['createProvider', 'saveProvider', 'deleteProvider', 'models'].includes(kind)
    ? ' Check the current settings before retrying.' : ''}`;
}
