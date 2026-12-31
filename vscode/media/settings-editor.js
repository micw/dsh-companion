/* Standalone settings presentation. Runtime values are read-only snapshots; drafts remain ephemeral. */
(() => {
  const vscode = acquireVsCodeApi();
  const { modelOverridesValid, modelsValid, searchValid, imagesValid, versionValid, remoteValid, restoredView, searchSummary } = globalThis.dshCompanionSettingsState;
  const content = document.getElementById('content');
  const connection = document.getElementById('connection');
  let view = restoredView(vscode.getState());
  let version; let versionChannel = 'master'; let versionPending; let versionChannelPending = false; let versionNeedsCheck = false;
  const versionBusy = () => !!versionPending || ['checking', 'downloading', 'installing'].includes(version?.phase);
  function versionRequest(action) {
    if (versionBusy() || (action === 'install' && (versionNeedsCheck || !version?.canInstall || version.phase !== 'available' || version.channel !== versionChannel))) return;
    if (action === 'check') versionNeedsCheck = false;
    versionPending = action;
    vscode.postMessage({ type: 'versionRequest', requestId: ++nextRequest, action, channel: versionChannel });
    if (view.category === 'version') render();
  }
  let remote; let remotePending; let remoteStatus; let remoteTimer; let remoteDraftRevision; let remoteStale = false; let remoteUncertain = false;
  let images; let imageBusy = false; let imageUnavailable = false; let imageUncertain = false;
  let models; let search; let phase = 'connecting'; let generation = 0; let loaded = false;
  let dirty = false; let nextRequest = 0; let saveDraft; let form; let formBusy = false;
  let notice; let rows = new Map(); let modelRows = new Map();
  let list; let filterInput; let filterSelect; let loadingRequest; let statusPending = false;
  const requests = new Map(); const rowBusy = new Set();
  const probing = new Set();
  const scrolls = new Map(); let discardTarget;
  const element = (tag, text, className) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; };
  const button = (text, action, className) => { const e = element('button', text, className); e.type = 'button'; e.addEventListener('click', action); return e; };
  const online = () => phase === 'connected' && loaded;
  function setDirty(value) { if (dirty === value) return; dirty = value; vscode.postMessage({ type: 'settingsDirty', dirty }); }
  function persist() { vscode.setState({ category: view.category, ...(view.id ? { id: view.id } : {}), scroll: content.scrollTop }); }
  function request(operation, success, failure, background = false) {
    if (phase !== 'connected') { failure?.(); return; }
    const requestId = ++nextRequest;
    const timer = setTimeout(() => {
      if (!requests.has(requestId)) return;
      requests.delete(requestId); if (!background) showError('The request timed out. Close and reopen settings before repeating a save or test.'); failure?.();
    }, 30000);
    requests.set(requestId, { generation, kind: operation.kind, timer, success, failure, background });
    vscode.postMessage({ type: 'settingsRequest', requestId, operation });
    return requestId;
  }
  function showError(text) { if (notice) { notice.textContent = text; notice.setAttribute('role', 'alert'); } }
  function navigate(target) {
    if (dirty) {
      if (discardTarget) return;
      const requestId = ++nextRequest; discardTarget = { target, requestId };
      vscode.postMessage({ type: 'settingsDiscardRequest', requestId }); return;
    }
    changeView(target);
  }
  function changeView(target) {
    scrolls.set(view.category + ':' + (view.id ?? ''), content.scrollTop);
    setDirty(false); view = target; render();
    content.scrollTop = scrolls.get(view.category + ':' + (view.id ?? '')) ?? target.scroll ?? 0;
    persist();
    if (view.category === 'version') versionRequest('load');
    if (view.category === 'images') loadImages();
    remotePolling(); if (view.category === 'remote') remoteRequest({ kind: 'load' });
    else if (!loaded && phase === 'connected') load();
  }
  for (const tab of document.querySelectorAll('[data-category]')) tab.addEventListener('click', () => navigate({ category: tab.dataset.category }));
  content.addEventListener('scroll', persist);
  function render() {
    rows = new Map(); modelRows = new Map(); form = undefined; saveDraft = undefined; filterInput = undefined; filterSelect = undefined;
    content.replaceChildren();
    for (const tab of document.querySelectorAll('[data-category]')) tab.setAttribute('aria-current', tab.dataset.category === view.category ? 'page' : 'false');
    const head = element('div', undefined, 'section-heading'); head.append(element('h2', view.category === 'images' ? 'Image generation' : view.category === 'models' ? 'Models' : view.category === 'version' ? 'Version' : view.category === 'remote' ? 'Remote' : 'Web Search'));
    if (view.category === 'models') head.append(button('Refresh', () => {
      if (phase !== 'connected') { vscode.postMessage({ type: 'settingsReconnect' }); return; }
      if (dirty) { navigate({ ...view }); return; }
      load();
    })); content.append(head);
    notice = element('p', '', 'notice'); notice.setAttribute('role', 'status'); content.append(notice);
    if (view.category === 'images') { renderImages(); return; }
    if (view.category === 'version') { renderVersion(); return; }
    if (view.category === 'remote') { renderRemote(); return; }
    if (!loaded) { notice.textContent = phase === 'connected' ? 'Loading settings…' : 'Connecting to DSH…'; return; }
    if (view.category === 'models') renderModels(); else renderSearch();
    controls();
  }
  function loadImages() {
    if (imageBusy || phase !== 'connected') return;
    imageBusy = true;
    request({ kind: 'images', command: { kind: 'list' } }, result => {
      imageBusy = false; imageUnavailable = !imagesValid(result.images);
      if (!imageUnavailable) { images = result.images; imageUncertain = false; if (view.category === 'images') setDirty(false); }
      if (view.category === 'images') render();
    }, () => { imageBusy = false; imageUnavailable = true; if (view.category === 'images') render(); });
  }
  function renderImages() {
    content.append(button('Refresh', () => {
      if (dirty && !imageUncertain) { navigate({ category: 'images' }); return; }
      loadImages();
    }));
    if (!images || imageUnavailable) {
      notice.textContent = imageUnavailable ? 'Image generation settings are unavailable in this Runtime. A newer Runtime will be used on a future activation.' : 'Loading image generation settings…'; return;
    }
    content.append(element('p', 'Enable image routes and arrange their priority. Disabled by default. Connections share their existing provider account and budget. No automatic failover occurs after dispatch.'));
    if (imageUncertain) notice.textContent = 'The save outcome is unknown. Refresh before saving again.';
    const ordered = [...images.enabledRoutes, ...images.routes.map(r => r.id).filter(id => !images.enabledRoutes.includes(id))];
    let selected = [...images.enabledRoutes];
    beginForm('Available image routes');
    const host = element('div'); form.append(host);
    const paint = () => {
      host.replaceChildren();
      for (const id of [...selected, ...ordered.filter(id => !selected.includes(id))]) {
        const route = images.routes.find(r => r.id === id);
        const row = element('article', undefined, 'summary-row');
        const label = element('label'); const check = element('input'); check.type = 'checkbox'; check.checked = selected.includes(id);
        check.addEventListener('change', () => { selected = check.checked ? [...selected, id] : selected.filter(value => value !== id); setDirty(true); paint(); });
        label.append(check, element('span', route ? `${route.displayName} · ${route.model}` : `Unavailable route · ${id}`));
        const details = element('p', route ? `${route.id} · ${route.accountProvider} · ${route.operations.map(o => o === 'generate' ? 'Generate' : 'Edit').join(' / ')}` : 'This route is no longer available. Disable it before saving.');
        const actions = element('div', undefined, 'row-actions');
        for (const [title, delta] of [['Move up', -1], ['Move down', 1]]) {
          const index = selected.indexOf(id); const move = button(title, () => { const next = index + delta; [selected[index], selected[next]] = [selected[next], selected[index]]; setDirty(true); paint(); });
          move.dataset.readonly = String(index < 0 || index + delta < 0 || index + delta >= selected.length); actions.append(move);
        }
        row.append(label, details, actions); host.append(row);
      }
      controls();
    };
    paint();
    const save = () => {
      if (phase !== 'connected' || imageBusy || imageUncertain) { vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
      const owner = form;
      imageBusy = true; formBusy = true; controls();
      request({ kind: 'images', command: { kind: 'configure', routes: selected } }, result => {
        imageBusy = false; formBusy = false;
        if (!imagesValid(result.images)) { imageUncertain = true; controls(); showError('Image settings response was invalid. Refresh before saving again.'); vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
        images = result.images;
        if (view.category === 'images' && owner === form) { setDirty(false); render(); }
      }, () => { imageBusy = false; formBusy = false; imageUncertain = true; controls(); showError('Image settings could not be confirmed. Refresh before saving again.'); vscode.postMessage({ type: 'settingsSaveRejected' }); });
    };
    const actions = element('div', undefined, 'toolbar'); actions.append(button('Save', save), button('Discard', () => navigate({ category: 'images' }))); form.append(actions);
    saveDraft = save; form.addEventListener('submit', e => { e.preventDefault(); save(); }); controls();
  }
  function remotePolling() {
    clearInterval(remoteTimer); remoteTimer = undefined;
    if (view.category !== 'remote' || document.visibilityState === 'hidden') return;
    remoteTimer = setInterval(() => remoteRequest({ kind: 'load' }), 5000);
  }
  function remoteRequest(command) {
    if (phase !== 'connected' || remotePending || (command.kind !== 'load' && remoteUncertain)) return false;
    const requestId = ++nextRequest; const kind = command.kind;
    const timer = setTimeout(() => {
      if (remotePending?.requestId !== requestId) return;
      if (kind !== 'load') remoteUncertain = true;
      remotePending = undefined; remoteControls();
      if (view.category === 'remote') showError('Remote settings timed out. The operation may still finish. Close and reopen Settings to reload configuration before repeating a save.');
      if (kind !== 'load') vscode.postMessage({ type: 'settingsSaveRejected' });
    }, 30000);
    remotePending = { requestId, generation, kind: command.kind, timer, owner: form };
    vscode.postMessage({ type: 'remoteSettingsRequest', requestId, command }); remoteControls(); return true;
  }
  function remoteControls() {
    if (view.category !== 'remote' || !form) return;
    for (const e of form.querySelectorAll('input, button')) e.disabled = phase !== 'connected' || !!remotePending || e.dataset.readonly === 'true' || ((remoteStale || remoteUncertain) && e.dataset.remoteMutation === 'true');
  }
  function renderRemote() {
    remoteStatus = element('p', remote ? `Status: ${remote.state} · ${remote.enabled ? 'Enabled' : 'Disabled'} · Runtime: ${remote.runtimeId}` : 'Loading Remote settings…');
    content.append(remoteStatus);
    if (!remote) return;
    beginForm('Remote gateway');
    const revision = remote.revision; remoteDraftRevision = revision; remoteStale = false;
    const enabled = field('Remote access enabled', 'checkbox', remote.enabled);
    const url = field('Gateway URL', 'url', remote.gatewayUrl, true); url.maxLength = 2048; url.placeholder = 'https://gateway.example.com/dsh';
    const name = field('Display name', 'text', remote.displayName); name.maxLength = 120;
    const token = field(remote.tokenConfigured ? 'Gateway token · configured' : 'Gateway token · not configured', 'password', '', false, !remote.tokenWritable);
    token.minLength = 32; token.maxLength = 512; token.pattern = '\\S{32,512}';
    form.append(element('p', 'Tokens are write-only and stored in the DSH Credential Store. Leave the token empty to keep the saved token. The default display name comes from the Runtime hostname.'));
    const submit = connect => {
      if (phase !== 'connected' || remotePending || remoteStale || remoteUncertain || !form.reportValidity()) { vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
      let gatewayUrl;
      try { gatewayUrl = new URL(url.value.trim()).href; } catch { showError('Enter a valid gateway URL.'); vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
      const command = { kind: 'save', revision, enabled: connect || enabled.checked, gatewayUrl, displayName: name.value.trim(), ...(token.value ? { token: token.value } : {}) };
      token.value = ''; remoteRequest(command);
    };
    const actions = element('div', undefined, 'toolbar');
    const save = element('button', 'Save'); save.type = 'submit';
    actions.append(save, button('Save / Connect', () => submit(true)), button('Disconnect', () => {
      if (dirty || remoteStale || remoteUncertain) { showError('Save or discard unsaved changes before disconnecting.'); return; }
      remoteRequest({ kind: 'disconnect', revision });
    }), button('Discard', () => navigate({ category: 'remote' })));
    for (const e of actions.querySelectorAll('button')) if (e.textContent !== 'Discard') e.dataset.remoteMutation = 'true';
    form.append(actions); form.addEventListener('submit', e => { e.preventDefault(); submit(false); }); saveDraft = () => submit(false);
    remoteControls();
  }
  function renderVersion() {
    const tools = element('div', undefined, 'toolbar');
    const channel = element('select'); channel.setAttribute('aria-label', 'Update channel');
    for (const name of ['master', 'stable']) { const option = element('option', name === 'master' ? 'Master' : 'Stable'); option.value = name; channel.append(option); }
    channel.value = versionChannel; channel.disabled = versionBusy();
    channel.addEventListener('change', () => {
      if (versionBusy() || !['master', 'stable'].includes(channel.value) || channel.value === versionChannel) return;
      versionChannel = channel.value; version = undefined; versionChannelPending = true; versionNeedsCheck = true; versionRequest('load');
    });
    const check = button('Check for Updates', () => versionRequest('check')); check.disabled = versionBusy() || !version;
    const install = button('Install update and restart', () => versionRequest('install'));
    install.disabled = versionBusy() || versionNeedsCheck || !version?.canInstall || version.phase !== 'available' || version.channel !== versionChannel;
    tools.append(channel, check, install); content.append(tools);
    notice.textContent = version?.message || (versionPending === 'load' || !version ? 'Loading version information…' : '');
    if (version?.phase === 'error') notice.setAttribute('role', 'alert');
    const details = element('dl', undefined, 'version-details');
    for (const [label, value] of [['Installed version', version?.installedVersion], ['Target', version?.target], ['Available version', version?.available?.version], ['Size', version?.available ? `${version.available.size} bytes` : undefined], ['Published', version?.available?.publishedAt]]) {
      details.append(element('dt', label), element('dd', value ?? '—'));
    }
    content.append(details);
    if (version?.blockedReason) content.append(element('p', version.blockedReason, 'notice'));
    // Release URLs are intentionally not actionable in this editor.
    if (version?.progress !== null && version?.progress !== undefined) {
      const progress = element('progress'); progress.max = 100; progress.value = version.progress; progress.setAttribute('aria-label', 'Update progress');
      content.append(progress, element('p', `${version.progress}%`));
    }
  }
  function controls() {
    if (view.category === 'remote') { remoteControls(); return; }
    content.querySelectorAll('[data-mutate]').forEach(e => { e.disabled = !online() || e.dataset.readonly === 'true' || rowBusy.has(e.dataset.row); });
    if (form) for (const e of form.querySelectorAll('input, select, textarea, button')) e.disabled = !online() || formBusy || form.dataset.readonly === 'true' || e.dataset.readonly === 'true';
    patchModelRows();
  }
  function mutateButton(label, operation, row) {
    const e = button(label, () => {
      if (!online() || rowBusy.has(row)) return;
      const op = operation();
      if (op.kind === 'search' && op.command.kind === 'retry') probing.add(row);
      rowBusy.add(row); controls(); patch();
      const settle = () => { rowBusy.delete(row); probing.delete(row); controls(); patch(); };
      request(op, result => {
        settle();
        if (op.kind === 'deleteProvider' && !result.cancelled) changeView({ category: 'models' });
      }, settle);
    }); e.dataset.mutate = 'true'; e.dataset.row = row; return e;
  }
  function load() {
    if (loadingRequest !== undefined || phase !== 'connected') return;
    if (!loaded && !['version', 'remote'].includes(view.category)) render();
    loadingRequest = request({ kind: 'load' }, () => {
      loadingRequest = undefined;
      if (!loaded && models && search) { loaded = true; if (!['version', 'remote'].includes(view.category)) { render(); content.scrollTop = view.scroll ?? 0; } }
      else patch();
    }, () => { loadingRequest = undefined; });
  }
  function listRow(id) {
    let row = rows.get(id);
    if (!row) {
      const root = element('article', undefined, 'summary-row'); root.dataset.id = id;
      const info = element('div'); const title = element('strong'); const status = element('p');
      const actions = element('div', undefined, 'row-actions'); info.append(title, status); root.append(info, actions);
      row = { root, title, status, actions }; rows.set(id, row);
    }
    return row;
  }
  function place(row, index) { if (list.children[index] !== row.root) list.insertBefore(row.root, list.children[index] ?? null); }
  function reconcile(ids) { for (const [id, row] of rows) if (!ids.includes(id)) { row.root.remove(); rows.delete(id); } }
  function renderModels() {
    if (view.form === 'create') { providerForm(undefined, models.families.find(f => f.id === view.family)); return; }
    if (view.id) {
      const provider = models.providers.find(p => p.id === view.id);
      if (!provider) { notice.textContent = 'This provider is no longer available.'; content.append(button('Back to providers', () => navigate({ category: 'models' }))); return; }
      content.append(button('← All providers', () => navigate({ category: 'models' })));
      providerForm(provider); modelSection(provider); return;
    }
    const actions = element('div', undefined, 'toolbar');
    const families = element('select'); families.setAttribute('aria-label', 'Provider family');
    for (const f of models.families) { const option = element('option', f.name); option.value = f.id; option.disabled = f.maxInstances !== null && f.instanceCount >= f.maxInstances; families.append(option); }
    const add = button('Add provider', () => navigate({ category: 'models', form: 'create', family: families.value }));
    add.disabled = !models.writable || !models.families.some(f => f.maxInstances === null || f.instanceCount < f.maxInstances);
    add.dataset.mutate = 'true'; add.dataset.readonly = String(add.disabled);
    actions.append(families, add); content.append(actions);
    list = element('div'); content.append(list); patchModels();
  }
  function patchModels() {
    if (view.category !== 'models' || view.id || view.form) { patchModelRows(); return; }
    reconcile(models.providers.map(p => p.id));
    models.providers.forEach((p, index) => {
      const row = listRow(p.id); row.title.textContent = p.name;
      row.status.textContent = `${p.active ? 'Active' : p.enabled ? 'Configured' : 'Disabled'} · ${p.models.filter(m => m.enabled).length} enabled models`;
      if (!row.actions.children.length) row.actions.append(button('Manage', () => navigate({ category: 'models', id: p.id })));
      place(row, index);
    });
    if (!models.providers.length) notice.textContent = 'No provider configured. Add a provider to get started.';
  }
  function beginForm(title) {
    content.append(element('h3', title)); form = element('form'); form.className = 'edit-form'; content.append(form);
    form.addEventListener('input', () => setDirty(true)); form.addEventListener('change', () => setDirty(true));
    return form;
  }
  function field(label, type, value = '', required = false, readonly = false) {
    const wrapper = element('label', undefined, 'field'); wrapper.append(element('span', label));
    const input = element('input'); input.type = type; input.required = required;
    if (type === 'checkbox') input.checked = value === true; else input.value = value;
    input.maxLength = type === 'password' ? 4096 : type === 'url' ? 4096 : 100;
    if (type === 'password') { input.autocomplete = 'new-password'; input.placeholder = 'Enter a new key; stored keys cannot be read back'; }
    input.dataset.readonly = String(readonly); input.disabled = readonly;
    wrapper.append(input); form.append(wrapper); return input;
  }
  function formActions(operation, back) {
    const actions = element('div', undefined, 'toolbar'); const save = element('button', 'Save'); save.type = 'submit';
    actions.append(save, button('Cancel', () => navigate(back))); form.append(actions);
    const submit = () => {
      if (!online() || formBusy || !form.reportValidity()) { vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
      const op = operation(); if (!op) { vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
      // No password is retained in a draft object, editor state, or pending-request metadata.
      form.querySelectorAll('input[type="password"]').forEach(e => { e.value = ''; });
      formBusy = true; controls(); notice.textContent = 'Saving…';
      request(op, result => {
        formBusy = false;
        if (result.cancelled) { controls(); return; }
        setDirty(false); changeView(back);
      }, () => { formBusy = false; controls(); vscode.postMessage({ type: 'settingsSaveRejected' }); });
    };
    form.addEventListener('submit', e => { e.preventDefault(); submit(); }); saveDraft = submit;
  }
  function providerForm(provider, family) {
    if (!provider && !family) { notice.textContent = 'This provider family is no longer available.'; return; }
    const readonly = !models.writable;
    beginForm(provider ? provider.name : `New ${family.name} provider`);
    form.dataset.readonly = String(readonly);
    const enabled = field('Provider enabled', 'checkbox', provider?.enabled ?? true, false, readonly);
    const name = !provider || provider.instanceId ? field('Display name', 'text', provider?.name ?? family.name, true, readonly) : undefined;
    const familyId = provider?.familyId ?? family?.id;
    const compatible = ['openai-compatible', 'openai', 'tensorx'].includes(familyId);
    const defaultURL = familyId === 'openai' ? 'https://api.openai.com/v1' : familyId === 'tensorx' ? 'https://api.tensorx.ai/v1' : '';
    const url = !provider || ['dynamic', 'wrapper'].includes(provider.kind) ? field(provider?.kind === 'wrapper' ? 'Service URL' : compatible ? 'API root URL · required' : 'API URL · optional', 'url', provider?.baseURL ?? defaultURL, compatible || (provider?.kind === 'wrapper' && provider.enabled), readonly) : undefined;
    const key = field(provider?.credential.configured ? 'API key · configured' : 'API key · not configured', 'password', '', !provider && familyId !== 'openai-compatible', readonly || provider?.credential.writable === false);
    let protocol; let overrides;
    if (compatible) {
      const label = element('label', undefined, 'field'); label.append(element('span', 'Protocol'));
      protocol = element('select'); protocol.setAttribute('aria-label', 'Protocol');
      for (const value of (familyId === 'tensorx' ? ['openai-completions'] : ['openai-completions', 'openai-responses'])) { const option = element('option', value); option.value = value; protocol.append(option); }
      protocol.value = provider?.protocol ?? (familyId === 'openai' ? 'openai-responses' : 'openai-completions'); label.append(protocol); form.append(label);
      if (familyId === 'openai-compatible') {
        const modelsLabel = element('label', undefined, 'field'); modelsLabel.append(element('span', 'Model overrides · optional JSON array'));
        overrides = element('textarea'); overrides.maxLength = 100000; overrides.rows = 8;
        overrides.value = provider?.modelOverrides === undefined ? '' : JSON.stringify(provider.modelOverrides, null, 2);
        overrides.placeholder = '[{"id":"model-id","contextWindow":128000,"maxTokens":8192,"input":["text"]}]';
        modelsLabel.append(overrides); form.append(modelsLabel);
        form.append(element('p', 'Use the explicit API root, including any required /v1 path. Each override requires id, contextWindow and maxTokens. Optional fields: name, reasoning and input (text/image). Leave blank for model discovery. API keys are write-only and optional for Custom profiles.'));
      } else form.append(element('p', 'Use the explicit API root, including any required /v1 path. Models are discovered automatically. API keys are write-only; required for new OpenAI and TensorX profiles.'));
    }
    formActions(() => {
      let modelOverrides;
      if (overrides) {
        try { modelOverrides = overrides.value.trim() ? JSON.parse(overrides.value) : []; } catch { showError('Enter a valid model overrides JSON array.'); return; }
        if (!modelOverridesValid(modelOverrides)) { showError('Invalid model overrides. Use at most 100 unique model IDs and positive token limits, with maxTokens no larger than contextWindow.'); return; }
      }
      const values = { enabled: enabled.checked, ...(compatible ? { protocol: protocol.value, ...(overrides ? { modelOverrides } : {}) } : {}), ...(name ? { displayName: name.value.trim() } : {}),
        ...(url && (provider || url.value.trim()) ? { baseURL: url.value.trim() } : {}), ...(key.value.trim() ? { apiKey: key.value } : {}) };
      return provider ? { kind: 'saveProvider', provider: provider.id, revision: provider.revision, ...values,
        ...(['dynamic', 'wrapper'].includes(provider.kind) && enabled.checked ? { test: true } : {}) }
        : { kind: 'createProvider', family: family.id, ...values };
    }, { category: 'models' });
    if (provider?.instanceId && provider.familyId) {
      const remove = mutateButton('Remove provider', () => ({ kind: 'deleteProvider', family: provider.familyId, instance: provider.instanceId, provider: provider.id, displayName: provider.name }), provider.id);
      remove.dataset.readonly = String(readonly); content.append(remove);
    }
  }
  function modelSection(provider) {
    content.append(element('h3', 'Models'));
    const tools = element('div', undefined, 'toolbar');
    filterInput = element('input'); filterInput.type = 'search'; filterInput.placeholder = 'Search models'; filterInput.setAttribute('aria-label', 'Search models');
    filterSelect = element('select'); filterSelect.setAttribute('aria-label', 'Filter models');
    for (const [value, label] of [['all', 'All models'], ['enabled', 'Enabled'], ['disabled', 'Disabled']]) { const o = element('option', label); o.value = value; filterSelect.append(o); }
    filterInput.addEventListener('input', patchModelRows); filterSelect.addEventListener('change', patchModelRows);
    tools.append(filterInput, filterSelect);
    for (const [label, enabled] of [['Enable all', true], ['Disable all', false]]) {
      const b = mutateButton(label, () => ({ kind: 'models', provider: provider.id, models: models.providers.find(p => p.id === provider.id).models.map(m => m.id), enabled, revision: models.modelPolicyRevision }), provider.id);
      b.dataset.readonly = String(!models.writable || !provider.models.length); tools.append(b);
    }
    content.append(tools); const host = element('div'); host.id = 'model-list'; content.append(host); patchModelRows();
  }
  function patchModelRows() {
    if (view.category !== 'models' || !view.id || !filterInput) return;
    const provider = models.providers.find(p => p.id === view.id); const host = document.getElementById('model-list'); if (!provider || !host) return;
    const query = filterInput.value.trim().toLocaleLowerCase(); const filter = filterSelect.value || 'all';
    for (const [index, model] of provider.models.entries()) {
      let row = modelRows.get(model.id);
      if (!row) {
        const label = element('label', undefined, 'model-row'); const input = element('input'); input.type = 'checkbox';
        input.addEventListener('change', () => {
          const wanted = input.checked; input.checked = models.providers.find(p => p.id === provider.id).models.find(m => m.id === model.id).enabled;
          rowBusy.add(model.id); controls(); patchModelRows();
          request({ kind: 'models', provider: provider.id, models: [model.id], enabled: wanted, revision: models.modelPolicyRevision },
            () => { rowBusy.delete(model.id); patchModelRows(); }, () => { rowBusy.delete(model.id); patchModelRows(); });
        });
        const text = element('span'); const nameEl = element('span'); const descriptionEl = element('small', undefined, 'model-description');
        text.append(nameEl, descriptionEl); label.append(input, text); row = { root: label, input, nameEl, descriptionEl }; modelRows.set(model.id, row);
      }
      row.nameEl.textContent = model.name;
      row.descriptionEl.textContent = model.description ?? ''; row.descriptionEl.hidden = !model.description;
      row.input.checked = model.enabled; row.input.disabled = !online() || !models.writable || !provider.enabled || rowBusy.has(model.id) || rowBusy.has(provider.id);
      row.root.hidden = !(filter === 'all' || (filter === 'enabled' ? model.enabled : !model.enabled)) || !`${model.name} ${model.id} ${model.description ?? ''}`.toLocaleLowerCase().includes(query);
      if (host.children[index] !== row.root) host.insertBefore(row.root, host.children[index] ?? null);
    }
    for (const [id, row] of modelRows) if (!provider.models.some(m => m.id === id)) { row.root.remove(); modelRows.delete(id); }
  }
  function renderSearch() {
    if (view.form === 'failover') {
      content.append(button('← All accesses', () => navigate({ category: 'search' })));
      beginForm('Failover settings'); const hours = field('Default cooldown (hours)', 'number', String(search.cooldownMs / 3600000)); hours.step = 'any'; hours.min = '0.000278'; hours.max = '720';
      form.append(element('p', 'Accesses are tried in priority order. Fallback may charge another account. Retry performs one potentially billed test search on the selected access only. Provider-enforced spending caps may be required.'));
      const revision = search.revision;
      formActions(() => ({ kind: 'search', command: { kind: 'cooldown', revision, cooldownMs: Math.round(Number(hours.value) * 3600000) } }), { category: 'search' }); return;
    }
    if (view.id || view.form === 'create') { searchForm(); return; }
    const tools = element('div', undefined, 'toolbar'); tools.append(button('Add access', () => navigate({ category: 'search', form: 'create' })), button('Failover settings', () => navigate({ category: 'search', form: 'failover' }))); content.append(tools);
    list = element('div'); content.append(list); patchSearch();
  }
  function searchForm() {
    const entry = view.id ? search.entries.find(e => e.id === view.id) : undefined;
    content.append(button('← All accesses', () => navigate({ category: 'search' })));
    if (view.id && !entry) { notice.textContent = 'This access is no longer available.'; return; }
    beginForm(entry ? entry.displayName : 'New search access');
    const family = element('select'); family.setAttribute('aria-label', 'Search provider');
    for (const [value, label] of [['brave', 'Brave'], ['exa', 'Exa']]) { const o = element('option', label); o.value = value; family.append(o); }
    family.value = entry?.family ?? 'brave'; family.dataset.readonly = String(!!entry); form.append(family);
    const name = field('Display name', 'text', entry?.displayName ?? '', true);
    const enabled = field('Access enabled', 'checkbox', entry?.enabled ?? true);
    const key = field(entry?.configured ? 'API key · configured' : 'API key', 'password', '', !entry, entry?.writable === false);
    if (entry?.writable === false) form.append(element('p', 'The Runtime environment supplies this key. Change it there and restart the Runtime.'));
    const revision = search.revision;
    formActions(() => ({ kind: 'search', command: { kind: 'save', revision, ...(entry ? { id: entry.id } : {}), family: family.value,
      displayName: name.value.trim(), enabled: enabled.checked, ...(key.value.trim() ? { apiKey: key.value } : {}) } }), { category: 'search' });
  }
  function patchSearch() {
    if (view.category !== 'search' || view.id || view.form) return;
    reconcile(search.entries.map(e => e.id));
    search.entries.forEach((entry, index) => {
      const row = listRow(entry.id); row.title.textContent = `${index + 1}. ${entry.displayName} · ${entry.family === 'brave' ? 'Brave' : 'Exa'}`;
      row.status.textContent = probing.has(entry.id) ? 'Checking…' : rowBusy.has(entry.id) ? 'Updating…' : searchSummary(entry);
      // Menus retain their open state across status refreshes; no row is detached merely to update a countdown.
      if (!row.actions.children.length) {
        const retry = mutateButton('Retry', () => ({ kind: 'search', command: { kind: 'retry', id: entry.id } }), entry.id);
        retry.dataset.retry = 'true'; row.actions.append(retry);
        const menu = element('details', undefined, 'action-menu'); const summary = element('summary', '⋯'); summary.setAttribute('aria-label', `Actions for ${entry.displayName}`); menu.append(summary);
        const items = element('div', undefined, 'menu-items'); menu.append(items);
        items.append(button('Edit', () => navigate({ category: 'search', id: entry.id })));
        const toggle = mutateButton('Disable', () => {
          const current = search.entries.find(e => e.id === entry.id);
          return { kind: 'search', command: { kind: 'save', revision: search.revision, id: current.id, family: current.family, displayName: current.displayName, enabled: !current.enabled } };
        }, entry.id);
        toggle.dataset.toggle = 'true'; items.append(toggle);
        for (const [label, direction] of [['Move up', 'up'], ['Move down', 'down']]) {
          const move = mutateButton(label, () => ({ kind: 'search', command: { kind: 'move', revision: search.revision, id: entry.id, direction } }), entry.id);
          move.dataset.direction = direction; items.append(move);
        }
        items.append(mutateButton('Remove', () => ({ kind: 'search', command: { kind: 'remove', revision: search.revision, id: entry.id } }), entry.id));
        row.actions.append(menu);
      }
      row.actions.querySelector('[data-retry]').hidden = entry.failure === null && !entry.checking && !probing.has(entry.id);
      row.actions.querySelector('[data-retry]').dataset.readonly = String(entry.checking);
      row.actions.querySelector('[data-toggle]').textContent = entry.enabled ? 'Disable' : 'Enable';
      for (const b of row.actions.querySelectorAll('[data-direction]')) b.dataset.readonly = String(b.dataset.direction === 'up' ? index === 0 : index === search.entries.length - 1);
      if (entry.failure) {
        if (!row.details) { row.details = element('details', undefined, 'failure-details'); row.details.append(element('summary', 'Failure details'), element('p')); row.root.children[0].append(row.details); }
        const f = entry.failure;
        const retry = ['transport', 'timeout', 'server', 'response'].includes(f.reason)
          ? 'No cooldown. Retried on the next search'
          : `${f.blockedUntil === null ? 'Manual retry required' : `Retry time: ${new Date(f.blockedUntil).toLocaleString()}`}. ${f.retrySource === 'provider' ? 'Provider retry time' : f.retrySource === 'default' ? 'Default cooldown' : 'Key replacement or successful Retry required'}`;
        row.details.children[1].textContent = `${f.message}. Failed: ${new Date(f.failedAt).toLocaleString()}. ${retry}.`;
      } else if (row.details) { row.details.remove(); row.details = undefined; }
      place(row, index);
    });
    if (!search.entries.length) notice.textContent = 'No search access configured. Add a Brave or Exa access.';
    controls();
  }
  function patch() { if (['images', 'version', 'remote'].includes(view.category) || !loaded) return; if (view.category === 'models') patchModels(); else patchSearch(); controls(); }
  window.addEventListener('message', ({ data: message }) => {
    if (!message || typeof message !== 'object') return;
    if (['remoteSettingsState', 'remoteSettingsFailed'].includes(message.type)) {
      const pending = remotePending;
      if (!pending || pending.requestId !== message.requestId || pending.generation !== generation || message.generation !== generation) return;
      clearTimeout(pending.timer); remotePending = undefined;
      if (message.type === 'remoteSettingsFailed' || !remoteValid(message.snapshot)) {
        if (view.category === 'remote') showError('Remote settings are unavailable. An upgraded Companion Runtime may be required. Reconnect and retry.');
        remoteControls(); if (pending.kind !== 'load') vscode.postMessage({ type: 'settingsSaveRejected' }); return;
      }
      const changedConfig = !remote || ['revision', 'enabled', 'gatewayUrl', 'displayName', 'tokenConfigured', 'tokenWritable', 'runtimeId'].some(key => remote[key] !== message.snapshot[key]);
      remote = message.snapshot;
      const ownsForm = view.category === 'remote' && pending.owner === form;
      if (pending.kind !== 'load' && ownsForm) setDirty(false);
      if (view.category === 'remote') {
        // Status-only polls retain form identity. Configuration changes cannot replace dirty drafts.
        if (!form || (pending.kind !== 'load' && ownsForm) || (!dirty && changedConfig)) render();
        else {
          if (dirty && (changedConfig || remoteDraftRevision !== remote.revision)) {
            remoteStale = true; showError('Remote settings changed in another window. Discard and reload this draft before saving or disconnecting.');
          }
          remoteStatus.textContent = `Status: ${remote.state} · ${remote.enabled ? 'Enabled' : 'Disabled'} · Runtime: ${remote.runtimeId}`; remoteControls();
        }
      }
      return;
    }
    if (message.type === 'versionState') {
      if (!versionValid(message.snapshot) || (versionChannelPending && message.snapshot.channel !== versionChannel)) return;
      version = message.snapshot; versionChannel = version.channel; versionPending = undefined;
      if (view.category === 'version') { const scroll = content.scrollTop; render(); content.scrollTop = scroll; }
      return;
    }
    if (message.type === 'settingsConnection') {
      if (!['connected', 'connecting', 'disconnected'].includes(message.phase) || !Number.isSafeInteger(message.generation) || typeof message.authority !== 'string' || message.authority.length > 200) return;
      const changed = generation !== message.generation; phase = message.phase; generation = message.generation;
      connection.textContent = `${message.authority} · ${phase === 'connected' ? 'Connected' : phase === 'connecting' ? 'Connecting…' : 'Disconnected · showing last loaded settings'}`;
      if (phase !== 'connected' || changed) {
        if (remotePending) { clearTimeout(remotePending.timer); if (remotePending.kind !== 'load') { remoteUncertain = true; vscode.postMessage({ type: 'settingsSaveRejected' }); } remotePending = undefined; }
        for (const r of requests.values()) { clearTimeout(r.timer); r.failure?.(); } requests.clear(); loadingRequest = undefined; statusPending = false;
      }
      remoteControls(); if (phase === 'connected' && view.category === 'remote') remoteRequest({ kind: 'load' });
      if (phase === 'connected' && view.category === 'images') loadImages();
      controls(); if (phase === 'connected' && view.category !== 'remote' && (changed || !loaded)) load(); else if (!loaded && !['version', 'remote'].includes(view.category)) render(); return;
    }
    if (message.type === 'settingsDiscardResult') {
      if (typeof message.accepted !== 'boolean' || !discardTarget || message.requestId !== discardTarget.requestId) return;
      const { target } = discardTarget; discardTarget = undefined; if (message.accepted) changeView(target); return;
    }
    if (message.type === 'settingsDiscarded') { changeView({ category: view.category }); return; }
    if (message.type === 'settingsSaveDraft') { if (saveDraft && dirty) saveDraft(); else vscode.postMessage({ type: 'settingsSaveRejected' }); return; }
    if (!['settingsResult', 'settingsFailed'].includes(message.type) || message.generation !== generation) return;
    const pending = requests.get(message.requestId); if (!pending || pending.generation !== generation) return;
    clearTimeout(pending.timer); requests.delete(message.requestId);
    if (message.type === 'settingsFailed' || (pending.kind === 'load' && (!modelsValid(message.models) || !searchValid(message.search)))
      || (message.models !== undefined && !modelsValid(message.models)) || (message.search !== undefined && !searchValid(message.search))) {
      if (!pending.background) {
        const detail = message.type === 'settingsFailed' && typeof message.text === 'string'
          && message.text.length > 0 && message.text.length <= 512 ? message.text : undefined;
        showError(detail ?? 'Could not confirm the settings response. Reopen Settings to check the current state.');
      }
      pending.failure?.(); return;
    }
    if (message.models) models = message.models; if (message.search) search = message.search;
    patch(); pending.success?.(message);
  });
  setInterval(() => {
    if (!online() || document.visibilityState === 'hidden' || view.category !== 'search' || statusPending) return;
    statusPending = true; request({ kind: 'status' }, () => { statusPending = false; }, () => { statusPending = false; }, true);
  }, 5000);
  document.addEventListener('visibilitychange', remotePolling);
  window.addEventListener('pagehide', () => { clearInterval(remoteTimer); if (remotePending) clearTimeout(remotePending.timer); });
  remotePolling(); render(); content.scrollTop = view.scroll ?? 0; vscode.postMessage({ type: 'settingsReady' });
})();
