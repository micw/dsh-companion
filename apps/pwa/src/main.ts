import { QueueController } from './queue';
import { sendActionForGesture, submitModeForGesture, submittedPromptText } from '../../../ui/chat/src/queue';
import { Transport, draftKey, record, runtimes, sessions, websocketURL } from './protocol';
import { ChatView } from './view';
import { HistoryScrollCoordinator } from './history-scroll';
import { setupSidebar } from './sidebar';
import { configureDeployment } from './deployment';
import { readSelection, persistSelection } from './selection';
import { ModelControls } from './models';
import { setupPopover } from './popover';
import { ActivityController, renderActivity, type ConnectionPhase } from './activity';
import './style.css';
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
// Notices have a separate lifetime from connection/activity rendering. Keep the
// earliest unacknowledged notices and the latest overflow, without unbounded DOM.
const notices: string[] = [];
const status = (text: string) => {
  if (!text) notices.length = 0;
  else {
    const bounded = text.slice(0, 4096);
    if (!notices.includes(bounded)) {
      if (notices.length === 8) notices[7] = bounded;
      else notices.push(bounded);
    }
  }
  const node = get('status'), textValue = notices.join('\n'), hidden = !notices.length;
  if (node.textContent !== textValue) node.textContent = textValue;
  if (node.hidden !== hidden) node.hidden = hidden;
  if (get('dismiss-status').hidden !== hidden) get('dismiss-status').hidden = hidden;
};
get('dismiss-status').addEventListener('click', () => status(''));
const goalPattern = /^\/goal(?=$|[\t\n\r ])/u;
let goalChannel = '';
function goalResult(message = '') {
  get('goal-message').textContent = message;
  get('goal-result').hidden = !message;
}
get('dismiss-goal').addEventListener('click', () => goalResult());
const activity = new ActivityController();
let connectionPhase: ConnectionPhase = 'connecting';
function updateActivity() { renderActivity(get('activity'), activity.presentation(connectionPhase, connected && !!channelId && !recoveringView)); }
function connectionStatus(phase: ConnectionPhase) { connectionPhase = phase; updateActivity(); }
const runtime = get<HTMLSelectElement>('runtime'), session = get<HTMLSelectElement>('session'), composer = get<HTMLTextAreaElement>('composer');
let transport: Transport | undefined, channelId = '', selectedRuntime = '', selectedSession = '', busy = false, connected = false, generation = 0;
let connectionGeneration = 0;
let connecting = false, authRequired = false, retryAttempt = 0, recoveringView = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attemptAbort: AbortController | undefined;
const memoryDrafts = new Map<string, string>();
const available = () => document.visibilityState !== 'hidden' && navigator.onLine !== false;
function cancelRetry() { if (retryTimer !== undefined) clearTimeout(retryTimer); retryTimer = undefined; }
function scheduleRecovery() {
  if (retryTimer !== undefined || connecting || authRequired || !available()) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(retryAttempt++, 5)) * (0.8 + Math.random() * 0.2);
  retryTimer = setTimeout(() => { retryTimer = undefined; if (available() && !authRequired) void connect(); }, delay);
}
async function boundedFetch(url: string, init: RequestInit, signal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort(); signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) controller.abort();
  const timeout = setTimeout(abort, 10000);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    // Consume the body inside the same deadline, rather than leaving json() unbounded.
    const data: unknown = response.ok && url !== './api/login' ? await response.json() : undefined;
    return { response, data };
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
}
let pendingApprovals = 0, pendingModelChanges = 0, pendingStops = 0;
declare const __SHELL_VERSION__: string;
const syncNavigation = setupSidebar(() => {
  if (connected && selectedRuntime) void refreshSessions();
});
const initialSelection = readSelection(window);
let wantedRuntime = initialSelection.runtime, wantedSession = initialSelection.session;
const models = new ModelControls(get('model'), get('effort'), get('model-apply'), get('model-status'), async selection => {
  const owner = connectionGeneration, runtimeId = selectedRuntime, activeChannel = channelId;
  if (!transport || !activeChannel || !connected || recoveringView) throw new Error('Not connected');
  pendingModelChanges++;
  try {
    const result = await transport.request(runtimeId, 'session.model.select', { channelId: activeChannel, ...selection });
    if (owner !== connectionGeneration || runtimeId !== selectedRuntime || activeChannel !== channelId) throw new Error('Selection owner changed');
    return result;
  } finally { pendingModelChanges--; }
}, { trigger: get('model-trigger'), panel: get('model-picker'), choices: get('model-options'), efforts: get('effort-options'), search: get('model-search') });
const closeSessionInfo = setupPopover(get('session-info-trigger'), get('session-info-panel'));
const resetView = () => { goalResult(); activity.reset(); updateActivity(); closeSessionInfo(); models.reset(); models.connection(connected, !!channelId); historyScroll.reset(); view.reset(); queue.reset(); historyScroll.layout(); };
const view = new ChatView(get('chat'), async (token, outcome) => {
  const owner = connectionGeneration, runtimeId = selectedRuntime, activeChannel = channelId;
  if (!transport || !activeChannel || !connected || recoveringView) return false;
  pendingApprovals++;
  try {
    const result = await transport.request(runtimeId, 'session.approval', { channelId: activeChannel, token, outcome });
    if (owner !== connectionGeneration || runtimeId !== selectedRuntime || activeChannel !== channelId) return false;
    if (!record(result) || typeof result.accepted !== 'boolean') throw new Error('Approval outcome indeterminate. Refresh before retrying.');
    return result.accepted;
  } finally { pendingApprovals--; }
}, value => { queue.runningState(value); }, status, hasMore => historyScroll.historyState(hasMore), () => historyScroll?.layout(), true);
const historyScroll = new HistoryScrollCoordinator(get('chat'), get<HTMLButtonElement>('scroll-bottom'), {
  scroll: view.scroll, scrollToLatest: () => view.scrollToLatest(),
  requestHistory: async () => {
    const owner = connectionGeneration, runtimeId = selectedRuntime, activeChannel = channelId, currentTransport = transport;
    if (!connected || !currentTransport || !activeChannel) throw new Error('Not connected');
    const result = await currentTransport.request(runtimeId, 'session.history', { channelId: activeChannel });
    if (owner !== connectionGeneration || runtimeId !== selectedRuntime || activeChannel !== channelId || currentTransport !== transport || !connected) throw new Error('History owner changed');
    return result;
  }, onError: () => status('History could not be loaded. Scroll up to retry.'),
});
function updateQueueControls() {
  const ready = connected && !!channelId && !recoveringView;
  get<HTMLButtonElement>('stop').disabled = !ready || !!pendingStops || !!queue.pending || !(queue.running || queue.hasQueue);
  get<HTMLButtonElement>('send').disabled = !ready || busy || !!pendingStops || !!queue.pending;
  const action = goalPattern.test(composer.value.trim()) ? { label: 'Goal', title: 'Run /goal' }
    : sendActionForGesture(queue.running, false, composer.value);
  get('send').textContent = action.label; get('send').title = action.title;
}
const queue = new QueueController(get('queue-preview'), composer, {
  request: async (op, payload) => {
    const owner = connectionGeneration, runtimeId = selectedRuntime, activeChannel = channelId, currentTransport = transport;
    if (!connected || recoveringView || !activeChannel || !currentTransport) throw new Error('Not connected');
    const result = await currentTransport.request(runtimeId, op, { ...payload, channelId: activeChannel });
    if (owner !== connectionGeneration || runtimeId !== selectedRuntime || activeChannel !== channelId || currentTransport !== transport || !connected) throw new Error('Queue action owner changed');
    return result;
  }, status, draftChanged: saveDraft, changed: () => queueMicrotask(updateQueueControls),
});
// Install after construction: its initial rendering must not access this binding.
composer.addEventListener('input', updateQueueControls);
function saveDraft() { if (selectedRuntime && selectedSession) { const key = draftKey(selectedRuntime, selectedSession); memoryDrafts.set(key, composer.value); try { sessionStorage.setItem(key, composer.value); } catch { status('Draft storage unavailable; keep this tab open.'); } } }
function restoreDraft() { const key = draftKey(selectedRuntime, selectedSession); if (memoryDrafts.has(key)) { composer.value = memoryDrafts.get(key)!; return; } try { composer.value = sessionStorage.getItem(key) ?? ''; } catch { composer.value = ''; } }
composer.addEventListener('input', saveDraft);
function controls(value: boolean) { connected = value; if (!value) { session.replaceChildren(); syncNavigation.setSearch(); activity.reset(); connectionPhase = authRequired ? 'login' : 'reconnecting'; } updateActivity(); queue.connection(value && !!channelId && !recoveringView); if (!value) for (const button of get('chat').querySelectorAll<HTMLButtonElement>('.approval-panel button')) button.disabled = true; historyScroll.connection(value); models.connection(connected, !!channelId); for (const id of ['runtime','session','refresh','send']) get<HTMLButtonElement>(id).disabled = !value; syncNavigation(); updateQueueControls(); }
async function run(op: string, payload: unknown) { const owner = connectionGeneration; try { if (!transport) throw new Error('Not connected'); return await transport.request(selectedRuntime, op, payload); } catch (e) { if (owner === connectionGeneration) status(e instanceof Error ? e.message : 'Request failed'); throw e; } }
async function refreshSessions() {
  const socket = transport, id = selectedRuntime;
  if (!connected || !socket || !id) return;
  const epoch = ++generation;
  const current = () => connected && epoch === generation && selectedRuntime === id && socket === transport;
  syncNavigation.setSearch(undefined, true);
  try {
    const result = await socket.request(id, 'sessions.list', {});
    if (!current()) return;
    const list = sessions(result);
    session.replaceChildren(new Option('Choose a session', '')); for (const s of list) session.add(new Option(`${s.running ? '● ' : ''}${s.displayTitle || s.sessionId} — ${s.cwd}`, s.sessionId));
    const restore = !channelId && wantedSession && list.some(s => s.sessionId === wantedSession);
    if (restore) selectedSession = wantedSession;
    session.value = selectedSession;
    if (selectedSession && !list.some(s => s.sessionId === selectedSession)) {
      saveDraft(); await detach();
      if (!current()) return;
      selectedSession = ''; composer.value = ''; resetView(); persistSelection(window, selectedRuntime, '');
    }
    syncNavigation.setSearch(record(result) && result.sessionSearch === true
      ? query => socket.request(id, 'sessions.search', { query }) : undefined);
    if (wantedSession && !restore && !list.some(s => s.sessionId === wantedSession)) { wantedSession = ''; persistSelection(window, selectedRuntime, selectedSession); }
    if (restore) { wantedSession = ''; persistSelection(window, selectedRuntime, selectedSession); await attachSelected(); }
  } catch (error) {
    if (!current()) return;
    syncNavigation.setSearch();
    status(error instanceof Error ? error.message : 'Session refresh failed');
  }
}
async function detach() { const old = channelId; channelId = ''; activity.reset(); updateActivity(); queue.connection(false); updateQueueControls(); historyScroll.reset(); models.reset(); models.connection(connected, false); if (old && transport) try { await transport.request(selectedRuntime, 'session.detach', { channelId: old }); } catch { /* No retries for detached channels. */ } }
function runtimeList(value: unknown) {
  const list = runtimes(value); runtime.replaceChildren(new Option('Choose a runtime', '')); for (const r of list) runtime.add(new Option(r.name, r.runtimeId));
  if (selectedRuntime && !list.some(r => r.runtimeId === selectedRuntime)) { saveDraft(); wantedRuntime = selectedRuntime; wantedSession = selectedSession || wantedSession; selectedRuntime = ''; selectedSession = ''; channelId = ''; generation++; resetView(); session.replaceChildren(); syncNavigation.setSearch(); composer.value = ''; status('Selected runtime disconnected.'); }
  if (!selectedRuntime && wantedRuntime && list.some(r => r.runtimeId === wantedRuntime)) { selectedRuntime = wantedRuntime; wantedRuntime = ''; if (!wantedSession) persistSelection(window, selectedRuntime, ''); if (connected) void refreshSessions(); }
  runtime.value = selectedRuntime; syncNavigation();
}
async function connect() {
  cancelRetry(); attemptAbort?.abort();
  const abort = new AbortController(); attemptAbort = abort;
  connecting = true; authRequired = false;
  const owner = ++connectionGeneration; generation++; busy = false;
  const owns = () => owner === connectionGeneration;
  saveDraft(); wantedRuntime = selectedRuntime || wantedRuntime; wantedSession = selectedSession || wantedSession;
  recoveringView = true; controls(false); channelId = ''; models.reset(); get<HTMLButtonElement>('stop').disabled = true;
  transport?.close(); transport = undefined; session.value = '';
  connectionStatus('reconnecting');
  try {
    const { response: me, data: identity } = await boundedFetch('./api/me', { credentials: 'same-origin', cache: 'no-store' }, abort.signal);
    if (!owns()) return;
    if (me.status === 401 || me.status === 403) { authRequired = true; connecting = false; get('login').hidden = false; connectionStatus('login'); status('Authentication expired. Log in to continue.'); return; }
    if (!me.ok) throw new Error('Gateway unavailable. Retrying when online.');
    get('login').hidden = true;
    if (!record(identity) || typeof identity.csrfToken !== 'string') throw new Error('Invalid authentication response');
    const { response, data } = await boundedFetch('./api/runtimes', { credentials: 'same-origin', cache: 'no-store' }, abort.signal); if (!owns()) return; if (!response.ok) throw new Error('Cannot load runtimes');
    if (!record(data)) throw new Error('Invalid runtime response'); runtimeList(data.runtimes);
    const socket = new WebSocket(websocketURL(document.baseURI));
    transport = new Transport(socket, frame => {
      if (!owns()) return;
      if (frame.type === 'runtimes') runtimeList(frame.runtimes);
      else if (frame.runtimeId === selectedRuntime && frame.channelId === channelId && channelId) {
        if (record(frame.event) && frame.event.type === 'remoteCapabilities') {
          const args = frame.event.args;
          goalChannel = Array.isArray(args) && record(args[0]) && args[0].goalCommand === true ? channelId : '';
        }
        if (record(frame.event) && frame.event.type === 'reset') { recoveringView = false; historyScroll.reset(); } historyScroll.beforeEvent(frame.event); queue.connection(connected && !recoveringView); queue.event(frame.event); models.event(frame.event); view.event(frame.event); activity.event(frame.event); updateActivity(); queue.suppressContext(view.pendingContextIds); updateQueueControls(); historyScroll.afterEvent(frame.event); }
    }, text => { if (!owns()) return; status(text); if (socket.readyState !== WebSocket.OPEN) { controls(false); get<HTMLButtonElement>('stop').disabled = true; } });
    const openTimeout = setTimeout(() => { if (owns() && connecting) lost(); }, 10000);
    const lost = () => {
      if (!owns()) return;
      clearTimeout(openTimeout); saveDraft(); connectionGeneration++; generation++; connecting = false;
      recoveringView = true; controls(false); channelId = ''; models.reset(); get<HTMLButtonElement>('stop').disabled = true;
      transport?.close(); transport = undefined;
      connectionStatus('reconnecting'); scheduleRecovery();
    };
    socket.addEventListener('open', () => { if (!owns()) return; clearTimeout(openTimeout); connecting = false; retryAttempt = 0; controls(true); get('login').hidden = true; connectionStatus('connected'); if (selectedRuntime) void refreshSessions(); });
    socket.addEventListener('close', lost);
    socket.addEventListener('error', lost);
  } catch (e) { if (owns()) { connecting = false; status(e instanceof Error ? e.message : 'Connection failed'); scheduleRecovery(); } }
}
get('login').addEventListener('submit', async e => {
  e.preventDefault(); cancelRetry(); attemptAbort?.abort(); connecting = true; authRequired = false; saveDraft(); wantedRuntime = selectedRuntime || wantedRuntime; wantedSession = selectedSession || wantedSession; const owner = ++connectionGeneration; generation++; transport?.close(); transport = undefined; channelId = ''; models.reset(); controls(false); const token = get<HTMLInputElement>('token'); const value = token.value; token.value = '';
  const abort = new AbortController(); attemptAbort = abort;
  try { const { response } = await boundedFetch('./api/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: value }), cache: 'no-store' }, abort.signal); if (owner !== connectionGeneration) return; if (!response.ok) { authRequired = response.status === 401 || response.status === 403; if (authRequired) connectionStatus('login'); throw new Error('Login failed'); } await connect(); }
  catch (e) { if (owner === connectionGeneration) { connecting = false; status(e instanceof Error ? e.message : 'Login failed'); scheduleRecovery(); } }
});
runtime.onchange = async () => {
  const choice = runtime.value;
  saveDraft(); wantedRuntime = ''; wantedSession = ''; persistSelection(window, choice, '');
  const closing = detach();
  const epoch = ++generation;
  selectedRuntime = choice; selectedSession = ''; session.replaceChildren(); composer.value = ''; resetView();
  syncNavigation.setSearch();
  await closing;
  if (epoch === generation && selectedRuntime) await refreshSessions();
};
async function attachSelected() {
  if (!recoveringView) resetView(); restoreDraft(); if (!selectedSession || !connected) return;
  goalChannel = ''; goalResult();
  const current = crypto.randomUUID(); channelId = current; models.connection(connected, true);
  try { await run('session.attach', { sessionId: selectedSession, channelId: current }); if (channelId === current) updateActivity(); } catch { if (channelId === current) { channelId = ''; models.reset(); models.connection(connected, false); } }
}
session.onchange = async () => { const owner = connectionGeneration, choice = session.value; saveDraft(); wantedSession = ''; persistSelection(window, selectedRuntime, choice); await detach(); if (owner !== connectionGeneration) return; selectedSession = choice; syncNavigation(); await attachSelected(); };
async function send(controlHeld = false) {
  if (!connected || recoveringView || busy || pendingStops || queue.pending || !channelId || !submittedPromptText(composer.value)) return;
  const owner = connectionGeneration; const text = composer.value, key = draftKey(selectedRuntime, selectedSession), activeChannel = channelId; busy = true; get<HTMLButtonElement>('send').disabled = true;
  try {
    const line = submittedPromptText(text);
    if (goalPattern.test(line)) {
      // Steering strips a leading '!'; never turn that gesture into a command or prompt.
      if (text.startsWith('!')) return goalResult('Enter /goal without the steering prefix.');
      if (goalChannel !== activeChannel || !transport) return goalResult('/goal is unsupported by this runtime.');
      goalResult();
      try {
        const result = await transport.request(selectedRuntime, 'session.send', { channelId: activeChannel, text: line, mode: 'goal' });
        if (owner !== connectionGeneration || channelId !== activeChannel) return;
        if (!record(result) || (result.kind !== 'success' && result.kind !== 'error') ||
          Object.keys(result).some(key => key !== 'kind' && key !== 'text') ||
          (result.text !== undefined && (typeof result.text !== 'string' || result.text.length > 64 * 1024))) {
          return goalResult('/goal outcome indeterminate. Check the goal before retrying.');
        }
        if (result.kind === 'error') return goalResult(`/goal failed: ${result.text || 'Command rejected.'}`);
        goalResult(result.text || '/goal succeeded.');
        if (composer.value === text) { composer.value = ''; saveDraft(); }
      } catch (error) {
        if (owner === connectionGeneration && channelId === activeChannel) {
          goalResult(error instanceof Error ? error.message : '/goal failed.');
        }
      }
      return;
    }
    const mode = submitModeForGesture(queue.running, controlHeld, text);
    if (mode === 'steer' && !queue.capabilities.steering) throw new Error('Steering is unsupported by this runtime.');
   const result = await run('session.send', { channelId: activeChannel, text: submittedPromptText(text), ...(queue.capabilities.steering ? { mode } : {}) });
    if (owner !== connectionGeneration) return;
    if (!record(result) || typeof result.requestId !== 'string') throw new Error('Send outcome indeterminate. Check history before retrying.');
    if (channelId === activeChannel) queue.accepted(result.requestId, submittedPromptText(text), mode);
     // Acknowledgment only: indeterminate failures preserve the original draft.
    if (channelId === activeChannel && composer.value === text) { composer.value = ''; saveDraft(); }
    else try { if (sessionStorage.getItem(key) === text) sessionStorage.removeItem(key); } catch { /* Best effort. */ }
  } catch (e) { if (owner === connectionGeneration) status(e instanceof Error ? e.message : 'Send failed'); /* Never resend automatically. */ } finally { if (owner === connectionGeneration) { busy = false; updateQueueControls(); } }
}
get('send').onclick = e => { void send(e.ctrlKey); };
composer.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(e.ctrlKey); } });
get('stop').onclick = () => {
  if (!connected || recoveringView || !channelId || pendingStops) return;
  pendingStops++; updateQueueControls();
  void queue.stop().finally(() => { pendingStops--; updateQueueControls(); });
};
get('refresh').onclick = () => { if (selectedRuntime) void refreshSessions(); };
get('reconnect').onclick = () => void connect();
window.addEventListener('pagehide', saveDraft);
function foreground() { if (!available() || authRequired || connecting) return; void connect(); }
document.addEventListener('visibilitychange', () => { if (available()) foreground(); else cancelRetry(); });
window.addEventListener('pageshow', foreground);
window.addEventListener('online', foreground);
window.addEventListener('offline', cancelRetry);
controls(false); if (available()) void connect();
void configureDeployment({
  updateButton: get<HTMLButtonElement>('app-update'),
  version: typeof __SHELL_VERSION__ === 'undefined' ? undefined : __SHELL_VERSION__,
  status,
  beforeReload: () => {
    if (busy || pendingApprovals || pendingModelChanges || pendingStops || queue.pending) { status('Wait for the current action before updating.'); return false; }
    if (selectedRuntime && selectedSession) {
      try {
        sessionStorage.setItem(draftKey(selectedRuntime, selectedSession), composer.value);
        persistSelection(window, selectedRuntime, selectedSession);
      } catch { status('Draft storage unavailable. Copy your message before updating.'); return false; }
    } else if (composer.value) { status('Copy your message before updating without a selected session.'); return false; }
    return true;
  },
}).catch(() => status('App update check unavailable.'));
