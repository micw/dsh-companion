/* Secret-free editor state and validation; persisted state contains navigation only. */
(() => {
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const text = (value, max = 300) => typeof value === 'string' && value.length > 0 && value.length <= max;
  function modelOverridesValid(value) {
    return Array.isArray(value) && value.length <= 100 && new Set(value.map(m => m?.id)).size === value.length
      && value.every(m => record(m) && keys(m, ['id', 'name', 'contextWindow', 'maxTokens', 'reasoning', 'input'])
        && text(m.id) && m.id.trim() === m.id && (m.name === undefined || text(m.name, 100))
        && integer(m.contextWindow) && m.contextWindow > 0 && integer(m.maxTokens) && m.maxTokens > 0 && m.maxTokens <= m.contextWindow
        && (m.reasoning === undefined || typeof m.reasoning === 'boolean')
        && (m.input === undefined || (Array.isArray(m.input) && m.input.length > 0 && m.input.length <= 2
          && new Set(m.input).size === m.input.length && m.input.every(v => ['text', 'image'].includes(v)))));
  }
  function modelsValid(value) {
    return record(value) && keys(value, ['writable', 'modelPolicyRevision', 'families', 'providers'])
      && typeof value.writable === 'boolean' && integer(value.modelPolicyRevision)
      && Array.isArray(value.families) && value.families.length <= 1000
      && value.families.every(f => record(f) && keys(f, ['id', 'name', 'maxInstances', 'instanceCount']) && text(f.id) && text(f.name)
        && (f.maxInstances === null || (integer(f.maxInstances) && f.maxInstances > 0)) && integer(f.instanceCount))
      && new Set(value.families.map(f => f.id)).size === value.families.length
      && Array.isArray(value.providers) && value.providers.length <= 1000
      && new Set(value.providers.map(p => p?.id)).size === value.providers.length
      && value.providers.every(p => record(p) && keys(p, ['id', 'name', 'familyId', 'instanceId', 'kind', 'active', 'enabled', 'baseURL', 'protocol', 'modelOverrides', 'credential', 'revision', 'models'])
        && text(p.id) && text(p.name) && ['native', 'catalog', 'dynamic', 'wrapper'].includes(p.kind)
        && (p.familyId === undefined || value.families.some(f => f.id === p.familyId)) && (p.instanceId === undefined || text(p.instanceId))
        && typeof p.active === 'boolean' && typeof p.enabled === 'boolean' && integer(p.revision)
        && (p.baseURL === undefined || (typeof p.baseURL === 'string' && p.baseURL.length <= 4096))
        && (p.protocol === undefined || (['openai-compatible', 'openai', 'tensorx'].includes(p.familyId) && ['openai-completions', 'openai-responses'].includes(p.protocol) && !(p.familyId === 'tensorx' && p.protocol === 'openai-responses')))
        && (p.modelOverrides === undefined || (['openai-compatible', 'openai', 'tensorx'].includes(p.familyId) && modelOverridesValid(p.modelOverrides)))
        && record(p.credential) && keys(p.credential, ['ref', 'configured', 'writable', 'source'])
        && typeof p.credential.ref === 'string' && typeof p.credential.configured === 'boolean' && typeof p.credential.writable === 'boolean'
        && (p.credential.source === undefined || text(p.credential.source))
        && Array.isArray(p.models) && p.models.length <= 1000 && new Set(p.models.map(m => m?.id)).size === p.models.length
        && p.models.every(m => record(m) && keys(m, ['id', 'name', 'description', 'enabled']) && text(m.id) && text(m.name)
          && typeof m.enabled === 'boolean' && (m.description === undefined || (typeof m.description === 'string' && m.description.length <= 10000))));
  }
  function searchValid(value) {
    return record(value) && keys(value, ['revision', 'cooldownMs', 'entries']) && integer(value.revision)
      && integer(value.cooldownMs) && value.cooldownMs >= 1000 && value.cooldownMs <= 30 * 86400000
      && Array.isArray(value.entries) && value.entries.length <= 32 && new Set(value.entries.map(e => e?.id)).size === value.entries.length
      && value.entries.every(e => record(e) && keys(e, ['id', 'family', 'displayName', 'enabled', 'configured', 'writable', 'checking', 'failure'])
        && typeof e.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(e.id) && ['brave', 'exa'].includes(e.family) && text(e.displayName, 100)
        && ['enabled', 'configured', 'writable', 'checking'].every(k => typeof e[k] === 'boolean')
        && (e.failure === null || (record(e.failure) && keys(e.failure, ['reason', 'message', 'failedAt', 'blockedUntil', 'retrySource'])
          && ['credentials', 'quota', 'rate-limit', 'transport', 'timeout', 'server', 'response', 'access'].includes(e.failure.reason)
          && text(e.failure.message, 200) && integer(e.failure.failedAt) && (e.failure.blockedUntil === null || integer(e.failure.blockedUntil))
          && ['provider', 'default', 'manual'].includes(e.failure.retrySource))));
  }
  function imagesValid(value) {
    return record(value) && keys(value, ['routes', 'enabledRoutes'])
      && Array.isArray(value.routes) && value.routes.length <= 32
      && new Set(value.routes.map(r => r?.id)).size === value.routes.length
      && value.routes.every(r => record(r) && keys(r, ['id', 'displayName', 'accountProvider', 'model', 'operations'])
        && text(r.id) && text(r.displayName) && text(r.accountProvider) && r.model === 'gpt-image-2'
        && Array.isArray(r.operations) && r.operations.length > 0 && r.operations.length <= 2
        && new Set(r.operations).size === r.operations.length && r.operations.every(o => ['generate', 'edit'].includes(o)))
      && Array.isArray(value.enabledRoutes) && value.enabledRoutes.length <= 32
      && new Set(value.enabledRoutes).size === value.enabledRoutes.length
      && value.enabledRoutes.every(id => text(id));
  }
  function versionValid(value) {
    return record(value) && keys(value, ['installedVersion', 'target', 'channel', 'phase', 'available', 'canInstall', 'blockedReason', 'progress', 'message'])
      && text(value.installedVersion) && text(value.target) && ['master', 'stable'].includes(value.channel)
      && ['idle', 'checking', 'available', 'current', 'no-release', 'downloading', 'installing', 'error'].includes(value.phase)
      && typeof value.canInstall === 'boolean' && (value.blockedReason === null || text(value.blockedReason, 2000))
      && (value.progress === null || (integer(value.progress) && value.progress <= 100))
      && typeof value.message === 'string' && value.message.length <= 2000
      && (value.available === null || (record(value.available) && keys(value.available, ['version', 'size', 'publishedAt', 'releaseUrl'])
        && text(value.available.version) && integer(value.available.size) && text(value.available.publishedAt, 100)
        && text(value.available.releaseUrl, 2048)));
  }
  function remoteValid(value) {
    return record(value) && keys(value, ['revision', 'enabled', 'gatewayUrl', 'displayName', 'runtimeId', 'tokenConfigured', 'tokenWritable', 'state'])
      && integer(value.revision) && typeof value.enabled === 'boolean'
      && typeof value.gatewayUrl === 'string' && value.gatewayUrl.length <= 2048
      && text(value.displayName, 120) && typeof value.runtimeId === 'string' && value.runtimeId.length <= 128
      && typeof value.tokenConfigured === 'boolean' && typeof value.tokenWritable === 'boolean'
      && ['disabled', 'waiting-runtime', 'connecting', 'connected', 'retrying', 'error'].includes(value.state);
  }
  function restoredView(value) {
    if (!record(value) || !['models', 'search', 'images', 'remote', 'version'].includes(value.category)) return { category: 'models' };
    return { category: value.category, ...(['models', 'search'].includes(value.category) && text(value.id) ? { id: value.id } : {}),
      ...(Number.isFinite(value.scroll) && value.scroll >= 0 ? { scroll: Math.min(value.scroll, 1000000) } : {}) };
  }
  function searchSummary(entry, now = Date.now()) {
    if (!entry.enabled) return 'Disabled';
    if (entry.checking) return 'Checking…';
    if (!entry.failure) return entry.configured ? 'Ready' : 'API key missing';
    const reason = { credentials: 'Invalid or missing key', quota: 'Budget exhausted', 'rate-limit': 'Rate limited', transport: 'Connection failed', timeout: 'Timed out', server: 'Provider unavailable', response: 'Invalid response', access: 'Access denied' }[entry.failure.reason];
    if (['transport', 'timeout', 'server', 'response'].includes(entry.failure.reason)) return `${reason} · no cooldown; retried on next search`;
    const until = entry.failure.blockedUntil;
    return `${reason} · ${until === null ? 'manual retry required' : until <= now ? 'eligible for retry' : `retry in ${Math.ceil((until - now) / 60000)} min`}`;
  }
  globalThis.dshCompanionSettingsState = { modelOverridesValid, modelsValid, searchValid, imagesValid, versionValid, remoteValid, restoredView, searchSummary };
})();
