import { Transport, draftKey, record, runtimes, sessions, websocketURL } from './protocol';
import { ChatView } from './view';
import { setupSidebar } from './sidebar';
import { configureDeployment } from './deployment';
import './style.css';
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => { get('status').textContent = text; };
const runtime = get<HTMLSelectElement>('runtime'), session = get<HTMLSelectElement>('session'), composer = get<HTMLTextAreaElement>('composer');
let transport: Transport | undefined, channelId = '', selectedRuntime = '', selectedSession = '', busy = false, connected = false, generation = 0;
let connectionGeneration = 0;
const syncNavigation = setupSidebar();
const link = new URL(document.URL).searchParams;
let wantedRuntime = link.get('runtime') ?? '', wantedSession = link.get('session') ?? '';
const view = new ChatView(get('chat'), async (token, outcome) => {
  const owner = connectionGeneration, runtimeId = selectedRuntime, activeChannel = channelId;
  if (!transport || !activeChannel) return false;
  const result = await transport.request(runtimeId, 'session.approval', { channelId: activeChannel, token, outcome });
  if (owner !== connectionGeneration || runtimeId !== selectedRuntime || activeChannel !== channelId) return false;
  if (!record(result) || typeof result.accepted !== 'boolean') throw new Error('Approval outcome indeterminate. Refresh before retrying.');
  return result.accepted;
}, value => { get<HTMLButtonElement>('stop').disabled = !value; }, status, hasMore => { get<HTMLButtonElement>('history').disabled = !connected || !hasMore; });
function saveDraft() { if (selectedRuntime && selectedSession) try { sessionStorage.setItem(draftKey(selectedRuntime, selectedSession), composer.value); } catch { status('Draft storage unavailable; keep this tab open.'); } }
function restoreDraft() { try { composer.value = sessionStorage.getItem(draftKey(selectedRuntime, selectedSession)) ?? ''; } catch { composer.value = ''; } }
composer.addEventListener('input', saveDraft);
function controls(value: boolean) { connected = value; for (const id of ['runtime','session','refresh','history','send']) get<HTMLButtonElement>(id).disabled = !value; syncNavigation(); }
async function run(op: string, payload: unknown) { const owner = connectionGeneration; try { if (!transport) throw new Error('Not connected'); return await transport.request(selectedRuntime, op, payload); } catch (e) { if (owner === connectionGeneration) status(e instanceof Error ? e.message : 'Request failed'); throw e; } }
async function refreshSessions() {
  const epoch = ++generation; const id = selectedRuntime;
  try { const list = sessions(await run('sessions.list', {})); if (epoch !== generation || selectedRuntime !== id) return;
    session.replaceChildren(new Option('Choose a session', '')); for (const s of list) session.add(new Option(`${s.running ? '● ' : ''}${s.displayTitle || s.sessionId} — ${s.cwd}`, s.sessionId));
    const restore = !channelId && wantedSession && list.some(s => s.sessionId === wantedSession);
    if (restore) selectedSession = wantedSession;
    session.value = selectedSession; if (!list.some(s => s.sessionId === selectedSession)) { saveDraft(); await detach(); selectedSession = ''; composer.value = ''; view.reset(); }
    syncNavigation();
    if (restore) { wantedSession = ''; await attachSelected(); }
  } catch { /* run already reports failure */ }
}
async function detach() { const old = channelId; channelId = ''; if (old && transport) try { await transport.request(selectedRuntime, 'session.detach', { channelId: old }); } catch { /* No retries for detached channels. */ } }
function runtimeList(value: unknown) {
  const list = runtimes(value); runtime.replaceChildren(new Option('Choose a runtime', '')); for (const r of list) runtime.add(new Option(r.name, r.runtimeId));
  if (selectedRuntime && !list.some(r => r.runtimeId === selectedRuntime)) { saveDraft(); wantedRuntime = selectedRuntime; wantedSession = selectedSession || wantedSession; selectedRuntime = ''; selectedSession = ''; channelId = ''; generation++; view.reset(); session.replaceChildren(); composer.value = ''; status('Selected runtime disconnected.'); }
  if (!selectedRuntime && wantedRuntime && list.some(r => r.runtimeId === wantedRuntime)) { selectedRuntime = wantedRuntime; wantedRuntime = ''; if (connected) void refreshSessions(); }
  runtime.value = selectedRuntime; syncNavigation();
}
async function connect() {
  const owner = ++connectionGeneration; generation++; busy = false;
  const owns = () => owner === connectionGeneration;
  saveDraft(); wantedRuntime = selectedRuntime || wantedRuntime; wantedSession = selectedSession || wantedSession; transport?.close(); transport = undefined; controls(false); channelId = ''; selectedSession = ''; session.value = ''; composer.value = ''; view.reset();
  try {
    const me = await fetch('./api/me', { credentials: 'same-origin', cache: 'no-store' });
    if (!owns()) return;
    if (!me.ok) { get('login').hidden = false; status('Log in to continue.'); return; }
    const identity: unknown = await me.json(); if (!owns()) return; if (!record(identity) || typeof identity.csrfToken !== 'string') throw new Error('Invalid authentication response');
    const response = await fetch('./api/runtimes', { credentials: 'same-origin', cache: 'no-store' }); if (!owns()) return; if (!response.ok) throw new Error('Cannot load runtimes');
    const data: unknown = await response.json(); if (!owns()) return; if (!record(data)) throw new Error('Invalid runtime response'); runtimeList(data.runtimes);
    const socket = new WebSocket(websocketURL(document.baseURI));
    transport = new Transport(socket, frame => {
      if (!owns()) return;
      if (frame.type === 'runtimes') runtimeList(frame.runtimes);
      else if (frame.runtimeId === selectedRuntime && frame.channelId === channelId && channelId) view.event(frame.event);
    }, text => { if (!owns()) return; status(text); if (socket.readyState !== WebSocket.OPEN) { controls(false); get<HTMLButtonElement>('stop').disabled = true; } });
    socket.addEventListener('open', () => { if (!owns()) return; controls(true); get('login').hidden = true; status('Connected. Select a runtime and session; commands are never replayed.'); if (selectedRuntime) void refreshSessions(); });
    socket.addEventListener('error', () => { if (owns()) status('Connection failed. Use Reconnect to retry.'); });
  } catch (e) { if (owns()) status(e instanceof Error ? e.message : 'Connection failed'); }
}
get('login').addEventListener('submit', async e => {
  e.preventDefault(); const owner = ++connectionGeneration; generation++; transport?.close(); transport = undefined; controls(false); const token = get<HTMLInputElement>('token'); const value = token.value; token.value = '';
  try { const response = await fetch('./api/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: value }), cache: 'no-store' }); if (owner !== connectionGeneration) return; if (!response.ok) throw new Error('Login failed'); await connect(); }
  catch (e) { if (owner === connectionGeneration) status(e instanceof Error ? e.message : 'Login failed'); }
});
runtime.onchange = async () => { const owner = connectionGeneration; saveDraft(); wantedRuntime = ''; wantedSession = ''; await detach(); if (owner !== connectionGeneration) return; selectedRuntime = runtime.value; selectedSession = ''; session.replaceChildren(); composer.value = ''; view.reset(); syncNavigation(); if (selectedRuntime) await refreshSessions(); };
async function attachSelected() {
  view.reset(); get<HTMLButtonElement>('history').disabled = true; restoreDraft(); if (!selectedSession || !connected) return;
  const current = crypto.randomUUID(); channelId = current;
  try { await run('session.attach', { sessionId: selectedSession, channelId: current }); if (channelId === current) status('Session attached.'); } catch { if (channelId === current) channelId = ''; }
}
session.onchange = async () => { const owner = connectionGeneration; saveDraft(); wantedSession = ''; await detach(); if (owner !== connectionGeneration) return; selectedSession = session.value; syncNavigation(); await attachSelected(); };
get('send').onclick = async () => {
  if (busy || !channelId || !composer.value.trim()) return;
  const owner = connectionGeneration; const text = composer.value, key = draftKey(selectedRuntime, selectedSession), activeChannel = channelId; busy = true; get<HTMLButtonElement>('send').disabled = true;
  try { const result = await run('session.send', { channelId: activeChannel, text });
    if (owner !== connectionGeneration) return;
    if (!record(result) || typeof result.requestId !== 'string') throw new Error('Send outcome indeterminate. Check history before retrying.');
    // Acknowledgment only: indeterminate failures preserve the original draft.
    if (channelId === activeChannel && composer.value === text) { composer.value = ''; saveDraft(); }
    else try { if (sessionStorage.getItem(key) === text) sessionStorage.removeItem(key); } catch { /* Best effort. */ }
  } catch (e) { if (owner === connectionGeneration) status(e instanceof Error ? e.message : 'Send failed'); /* Never resend automatically. */ } finally { if (owner === connectionGeneration) { busy = false; get<HTMLButtonElement>('send').disabled = !connected; } }
};
get('stop').onclick = () => { if (channelId) void run('session.stop', { channelId }).catch(() => {}); };
get('history').onclick = () => { if (channelId) void run('session.history', { channelId }).catch(() => {}); };
get('refresh').onclick = () => { if (selectedRuntime) void refreshSessions(); };
get('reconnect').onclick = () => void connect();
get('latest').onclick = () => view.scrollToLatest();
window.addEventListener('pagehide', saveDraft);
controls(false); void connect();
void configureDeployment().catch(() => status('Static shell offline cache unavailable.'));
