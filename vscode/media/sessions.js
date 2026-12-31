const vscode = acquireVsCodeApi();
const search = document.getElementById('search');
const allWorkspaces = document.getElementById('all-workspaces');
const status = document.getElementById('status');
const sessions = document.getElementById('sessions');

let snapshot;
let searchResults;
let searchError;
let searchTimer;
let requestId = 0;
const outlines = new Map();
let outlineRequest = 0;

function outlineRow(sessionId) {
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'session-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  const body = document.createElement('div');
  body.className = 'session-outline';
  body.hidden = true;
  const outline = { toggle, body, requestId: 0 };
  const request = expanded => vscode.postMessage({ type: 'outlineExpanded', sessionId, expanded, requestId: outline.requestId });
  outline.start = () => {
    outline.requestId = ++outlineRequest;
    renderOutlineStatus(outline, 'Loading outline…');
    request(true);
  };
  outline.cancel = () => {
    if (outline.requestId !== 0) request(false);
    outline.requestId = 0;
  };
  toggle.addEventListener('click', () => {
    if (outlines.get(sessionId) !== outline) return;
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (!body.hidden) outline.start();
    else {
      outline.cancel();
      body.replaceChildren();
    }
  });
  return outline;
}

function renderOutlineStatus(outline, text, retry = false) {
  const status = document.createElement('p');
  status.className = 'outline-status';
  status.setAttribute('role', 'status');
  status.textContent = text;
  outline.body.replaceChildren(status);
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'outline-action';
    button.textContent = 'Retry';
    button.addEventListener('click', outline.start);
    outline.body.append(button);
  }
}

function renderOutline(data) {
  const outline = outlines.get(data.sessionId);
  if (!outline || outline.body.hidden || data.requestId !== outline.requestId) return;
  const unavailable = { busy: 'Other outlines are loading.', error: 'Could not load outline.',
    indexing: 'Outline is still indexing.', unavailable: 'Outline is unavailable for this session.' };
  if (Object.hasOwn(unavailable, data.phase)) {
    renderOutlineStatus(outline, unavailable[data.phase], true);
    return;
  }
  const isItem = item => isRecord(item) && typeof item.id === 'string' && typeof item.text === 'string'
    && Number.isInteger(item.level) && item.level >= 0 && item.level <= 6;
  if (!['complete', 'partial'].includes(data.phase) || typeof data.fork !== 'boolean'
    || !Array.isArray(data.current) || !data.current.every(isItem)
    || !Array.isArray(data.inherited) || !data.inherited.every(isItem)) return;
  const count = data.inherited.length + data.current.length;
  if (data.phase === 'partial') renderOutlineStatus(outline, 'Partial outline: some history could not be loaded.', true);
  else if (count === 0 && !data.fork) renderOutlineStatus(outline, 'No recorded titles for this session.');
  else outline.body.replaceChildren();
  if (data.fork) {
    const inherited = document.createElement('details');
    inherited.className = 'outline-inherited';
    const summary = document.createElement('summary');
    summary.textContent = 'Inherited history from the source session';
    inherited.append(summary);
    if (data.inherited.length > 0) {
      inherited.addEventListener('toggle', () => {
        if (inherited.open && inherited.children.length === 1) appendOutlineItems(inherited, data.inherited);
      });
    } else {
      const empty = document.createElement('p');
      empty.textContent = 'No recorded titles before the fork.';
      inherited.append(empty);
    }
    outline.body.append(inherited);
    const label = document.createElement('p');
    label.className = 'outline-status';
    label.textContent = data.current.length ? 'After the fork' : 'No recorded titles after the fork.';
    outline.body.append(label);
  }
  if (data.current.length > 0) appendOutlineItems(outline.body, data.current);
}

function appendOutlineItems(container, items) {
  const list = document.createElement('ul');
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'outline-action';
  let rendered = 0;
  const appendBatch = () => {
    const end = Math.min(rendered + 100, items.length);
    for (; rendered < end; rendered++) {
      const item = items[rendered];
      const row = document.createElement('li');
      row.dataset.level = String(item.level);
      row.textContent = item.text;
      list.append(row);
    }
    more.hidden = rendered === items.length;
    more.textContent = `Show more (${items.length - rendered} remaining)`;
  };
  more.addEventListener('click', appendBatch);
  container.append(list, more);
  appendBatch();
}

function pruneOutlines(items = []) {
  const visible = new Set(items.map(item => item.sessionId));
  for (const [id, outline] of outlines) {
    if (visible.has(id)) continue;
    outline.cancel();
    outlines.delete(id);
  }
}

window.addEventListener('message', ({ data }) => {
  if (!isRecord(data) || typeof data.type !== 'string') return;
  if (data.type === 'outline') {
    renderOutline(data);
    return;
  }
  if (data.type === 'status') {
    if (!['connecting', 'refreshing', 'error'].includes(data.phase) || typeof data.text !== 'string') return;
    renderStatus(data.phase, data.text);
    return;
  }
  if (data.type === 'sessions') {
    if (!isSessionsMessage(data)) return;
    snapshot = data;
    if (data.phase === 'pending') renderStatus('connecting', 'Connecting to DSH…');
    else render();
    return;
  }
  if (data.type === 'searching') {
    if (data.requestId !== requestId || typeof data.query !== 'string' || data.query !== search.value.trim()) return;
    searchResults = undefined;
    searchError = undefined;
    renderStatus('searching', 'Searching titles, questions, and answers…');
    return;
  }
  if (data.type === 'searchResults') {
    if (data.requestId !== requestId || !isSearchResultsMessage(data) || data.query !== search.value.trim()) return;
    searchResults = data;
    searchError = undefined;
    render();
    return;
  }
  if (data.type === 'searchFailed') {
    if (data.requestId !== requestId || typeof data.query !== 'string' || data.query !== search.value.trim() || typeof data.text !== 'string') return;
    searchResults = undefined;
    searchError = { query: data.query, text: data.text };
    render();
    return;
  }
  if (data.type === 'workspaceChanged') {
    refreshSearch();
  }
  if (data.type === 'focusSearch') search.focus();
});

allWorkspaces.addEventListener('change', refreshSearch);

function refreshSearch() {
  clearTimeout(searchTimer);
  requestId++;
  searchResults = undefined;
  searchError = undefined;
  const query = search.value.trim();
  if (query !== '') dispatchSearch(query);
  render();
}

search.addEventListener('input', () => {
  if (searchTimer !== undefined) clearTimeout(searchTimer);
  const query = search.value.trim();
  requestId++;
  searchResults = undefined;
  searchError = undefined;
  if (query === '') {
    searchResults = undefined;
    dispatchSearch(query);
    render();
    return;
  }
  renderStatus('searching', 'Searching titles, questions, and answers…');
  searchTimer = setTimeout(() => dispatchSearch(query), 200);
});

function dispatchSearch(query) {
  vscode.postMessage({ type: 'search', query, requestId, allWorkspaces: allWorkspaces.checked });
}

function render() {
  sessions.replaceChildren();
  status.replaceChildren();
  status.hidden = true;
  const query = search.value.trim();
  if (query !== '') {
    if (searchError?.query === query) {
      renderStatus('error', searchError.text);
      return;
    }
    if (searchResults === undefined || searchResults.query !== query) {
      renderStatus('searching', 'Searching titles, questions, and answers…');
      return;
    }
    if (searchResults.indexing) {
      status.hidden = false;
      status.dataset.kind = 'indexing';
      status.textContent = 'The search index is updating. Results may be incomplete or out of date.';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Search again';
      retry.addEventListener('click', refreshSearch);
      status.append(retry);
    }
    const current = new Map(snapshot?.sessions.map(session => [session.sessionId, session]));
    const matches = visibleSessions(searchResults.items.map(item => ({ ...item, ...current.get(item.sessionId) })));
    renderRows(matches, true);
    if (matches.length === 0) renderEmpty(searchResults.indexing ? 'No results yet.' : 'No matching titles, questions, or answers.');
    if (searchResults.hasMore) {
      const more = document.createElement('p');
      more.className = 'more';
      more.textContent = 'More matches exist. Refine the search to narrow the results.';
      sessions.append(more);
    }
    return;
  }
  if (snapshot === undefined || snapshot.phase !== 'ready') {
    renderStatus('connecting', 'Connecting to DSH…');
    return;
  }
  const visible = visibleSessions(snapshot.sessions);
  renderRows(visible, false);
  if (visible.length === 0) renderEmpty(allWorkspaces.checked ? 'No sessions yet.' : 'No sessions in this workspace.', true);
}

function visibleSessions(items) {
  return allWorkspaces.checked ? items : items.filter(item => item.workspaceKind === 'local');
}

function renderRows(items, searching) {
  pruneOutlines(items);
  for (const item of items) {
    const row = document.createElement('button');
    row.type = 'button';
    row.dataset.sessionId = item.sessionId;
    row.className = `session${item.sessionId === snapshot?.activeSessionId ? ' active' : ''}`;
    row.title = [item.title, item.cwd, new Date(item.updatedAt).toLocaleString(), item.sessionId]
      .filter(value => value !== undefined).join('\n');
    row.addEventListener('click', () => vscode.postMessage({ type: 'openSession', sessionId: item.sessionId }));
    const head = document.createElement('span');
    head.className = 'session-head';
    const title = document.createElement('strong');
    title.textContent = item.title;
    const meta = document.createElement('span');
    meta.className = 'session-meta';
    meta.textContent = item.running || item.backgroundRunning ? 'Running' : formatTime(item.updatedAt);
    meta.title = new Date(item.updatedAt).toLocaleString();
    head.append(title, meta);
    row.append(head);
    if (item.workspaceKind !== 'local') {
      const location = document.createElement('span');
      location.className = 'session-location';
      location.textContent = item.workspaceKind === 'unknown' ? 'Workspace path unknown' : `▱ ${item.workspaceLabel}`;
      row.append(location);
    }
    if (searching) {
      const snippet = document.createElement('span');
      snippet.className = 'session-snippet';
      const excerpt = item.snippet.replace(/\s+/gu, ' ').trim();
      snippet.textContent = item.titleMatch ? `Matched title: ${excerpt}` : excerpt;
      row.title += `\nRaw event #${item.seq}. Opens the Session without jumping to the event.`;
      row.append(snippet);
    }
    const group = document.createElement('div');
    const disclosure = outlines.get(item.sessionId) ?? outlineRow(item.sessionId);
    outlines.set(item.sessionId, disclosure);
    disclosure.toggle.setAttribute('aria-label', `Toggle outline for ${item.title}`);
    const header = document.createElement('div');
    header.className = 'session-row';
    header.append(disclosure.toggle, row);
    group.append(header, disclosure.body);
    sessions.append(group);
  }
}

function renderStatus(kind, text) {
  pruneOutlines();
  sessions.replaceChildren();
  status.replaceChildren();
  status.hidden = false;
  status.dataset.kind = kind;
  const label = document.createElement('span');
  label.textContent = text;
  status.append(label);
  if (kind === 'error') {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => search.value.trim() ? refreshSearch() : vscode.postMessage({ type: 'refresh' }));
    status.append(retry);
  }
}

function renderEmpty(text, offerNew = false) {
  const empty = document.createElement('section');
  empty.className = 'empty';
  const label = document.createElement('p');
  label.textContent = text;
  empty.append(label);
  if (offerNew) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'New Chat';
    button.addEventListener('click', () => vscode.postMessage({ type: 'newChat' }));
    empty.append(button);
  }
  sessions.append(empty);
}

function formatTime(updatedAt) {
  const deltaSeconds = Math.round((updatedAt - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (Math.abs(deltaSeconds) < 60) return formatter.format(deltaSeconds, 'second');
  const minutes = Math.round(deltaSeconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour');
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 30) return formatter.format(days, 'day');
  return new Date(updatedAt).toLocaleDateString();
}

function isSessionsMessage(value) {
  return (value.phase === 'pending' || value.phase === 'ready')
    && (value.activeSessionId === undefined || typeof value.activeSessionId === 'string')
    && Array.isArray(value.sessions) && value.sessions.every(isSession);
}

function isSearchResultsMessage(value) {
  return typeof value.query === 'string' && typeof value.hasMore === 'boolean' && typeof value.indexing === 'boolean'
    && Array.isArray(value.items) && value.items.length <= 40 && value.items.every(item => isSession(item)
      && typeof item.snippet === 'string' && item.snippet.length <= 480 && typeof item.titleMatch === 'boolean'
      && Number.isSafeInteger(item.seq) && item.seq >= 0);
}

function isSession(value) {
  return isRecord(value) && typeof value.sessionId === 'string' && typeof value.title === 'string'
    && typeof value.running === 'boolean' && typeof value.completed === 'boolean'
    && (value.backgroundRunning === undefined || typeof value.backgroundRunning === 'boolean')
    && typeof value.blank === 'boolean' && Number.isSafeInteger(value.updatedAt)
    && (value.cwd === undefined || typeof value.cwd === 'string')
    && ['local', 'foreign', 'unknown'].includes(value.workspaceKind)
    && (value.workspaceLabel === undefined || typeof value.workspaceLabel === 'string');
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

vscode.postMessage({ type: 'ready' });
