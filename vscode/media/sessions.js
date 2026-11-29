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

window.addEventListener('message', ({ data }) => {
  if (!isRecord(data) || typeof data.type !== 'string') return;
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
    dispatchSearch('');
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
    meta.textContent = item.running ? 'Running' : formatTime(item.updatedAt);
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
    sessions.append(row);
  }
}

function renderStatus(kind, text) {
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
    && typeof value.blank === 'boolean' && Number.isSafeInteger(value.updatedAt)
    && (value.cwd === undefined || typeof value.cwd === 'string')
    && ['local', 'foreign', 'unknown'].includes(value.workspaceKind)
    && (value.workspaceLabel === undefined || typeof value.workspaceLabel === 'string');
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

vscode.postMessage({ type: 'ready' });
