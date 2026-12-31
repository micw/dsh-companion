import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
const require = createRequire(new URL('../vscode/package.json', import.meta.url));
const { build } = require('esbuild');

const bundle = await build({
  entryPoints: [new URL('../vscode/src/sessionTree.ts', import.meta.url).pathname],
  bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false,
});
const uiSource = await readFile(new URL('../vscode/media/sessions.js', import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
const session = (sessionId, title = 'needle title') => ({
  sessionId, title, cwd: '/workspace', running: false, completed: true,
  blank: false, updatedAt: 1234,
});

async function providerHarness(t) {
  const posts = []; const calls = [];
  let receive;
  const disposable = { dispose() {} };
  const uri = path => ({ path, fsPath: path, toString: () => path });
  const vscode = {
    Uri: { joinPath: (root, ...parts) => uri([root.path, ...parts].join('/')) },
    workspace: {
      workspaceFolders: [{ uri: uri('/workspace') }],
      onDidChangeWorkspaceFolders: () => disposable,
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
    window: { withProgress: (_options, task) => task() },
  };
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name),
    AbortController, performance, console, queueMicrotask,
  });
  const browser = {
    snapshot: () => ({ phase: 'ready', sessions: [session('title-only'), session('second')] }),
    search: (query, workspace, signal) => new Promise((resolve, reject) => calls.push({ query, workspace, signal, resolve, reject })),
    dispose() {},
  };
  const provider = new module.exports.SessionSidebarProvider(uri('/extension'), async () => browser);
  t.after(() => provider.dispose());
  provider.resolveWebviewView({
    onDidDispose() {},
    onDidChangeVisibility() { return disposable; },
    webview: {
      cspSource: 'mock', asWebviewUri: value => value,
      onDidReceiveMessage: listener => { receive = listener; return disposable; },
      postMessage: message => posts.push(message),
    },
  });
  await flush();
  posts.length = 0;
  let requestId = 0;
  return { provider, posts, calls, search: async (query, allWorkspaces = false) => { receive({ type: 'search', query, requestId: ++requestId, allWorkspaces }); await flush(); } };
}

test('armed goals bridge idle rounds on the existing sidebar indicator without changing foreground state', async t => {
  const f = await providerHarness(t);
  f.provider.setGoalContinuing('second', true);
  await flush();
  assert.deepEqual(Array.from(f.posts.at(-1).sessions, s => [s.running, !!s.backgroundRunning]), [[false, false], [false, true]]);
  f.provider.setGoalContinuing('second', false);
  await flush();
  assert.equal(f.posts.at(-1).sessions[1].backgroundRunning, undefined);
});

test('sidebar waits for DSH and publishes exactly its ordered results and hasMore', async t => {
  const f = await providerHarness(t);
  await f.search('needle');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(Array.from(f.calls[0].workspace), ['/workspace']);
  assert.deepEqual(f.posts.map(post => post.type), ['searching']);
  const items = [
    { ...session('content-only', 'Content result'), snippet: 'question answer' },
    { ...session('second'), snippet: 'backend snippet' },
  ];
  f.calls[0].resolve({ items, hasMore: true });
  await flush();
  const results = f.posts.filter(post => post.type === 'searchResults');
  assert.equal(results.length, 1);
  assert.equal(results[0].query, 'needle');
  assert.equal(results[0].hasMore, true);
  assert.deepEqual(Array.from(results[0].items, item => item.sessionId), ['content-only', 'second']);
  assert.deepEqual(Array.from(results[0].items, item => item.snippet), ['question answer', 'backend snippet']);
  assert.ok(results[0].items.every(item => item.workspaceKind === 'local'));
});

test('matching local titles cannot hide backend failure or create an empty-result preview', async t => {
  const f = await providerHarness(t);
  await f.search('needle');
  f.calls[0].reject(new Error('Backend unavailable'));
  await flush();
  assert.equal(f.posts.some(post => post.type === 'searchResults'), false);
  const failure = f.posts.find(post => post.type === 'searchFailed');
  assert.equal(failure.query, 'needle');
  assert.match(failure.text, /Session discovery is unavailable/);
});

test('new and cleared searches abort stale requests and suppress late results and errors', async t => {
  const f = await providerHarness(t);
  await f.search('needle');
  await f.search('new query');
  assert.equal(f.calls[0].signal.aborted, true);
  f.calls[0].resolve({ items: [{ ...session('stale'), snippet: 'stale' }], hasMore: true });
  await flush();
  assert.equal(f.posts.some(post => post.type === 'searchResults'), false);
  await f.search('');
  assert.equal(f.calls[1].signal.aborted, true);
  f.calls[1].reject(new Error('Stale failure'));
  await flush();
  assert.equal(f.posts.some(post => post.type === 'searchFailed'), false);
  const results = f.posts.filter(post => post.type === 'searchResults');
  assert.equal(results.length, 1);
  assert.equal(results[0].query, '');
  assert.equal(results[0].items.length, 0);
});

function uiHarness() {
  class Element {
    children = []; dataset = {}; value = ''; checked = false; hidden = false;
    listeners = new Map(); classList = { toggle() {} }; ownText = '';
    set textContent(value) { this.ownText = value; this.children = []; }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
    setAttribute() {}
    addEventListener(type, listener) { this.listeners.set(type, listener); }
    emit(type) { this.listeners.get(type)?.(); }
    replaceChildren(...children) { this.ownText = ''; this.children = children; }
    append(...children) { this.children.push(...children); }
    querySelectorAll() { return this.children.filter(child => child.className?.split(' ').includes('session')); }
  }
  const elements = new Map(['search', 'all-workspaces', 'status', 'sessions', 'outline', 'outline-inherited', 'outline-inherited-items', 'outline-items', 'outline-empty'].map(id => [id, new Element()]));
  const messages = []; let receive; let timer;
  vm.runInNewContext(uiSource, {
    acquireVsCodeApi: () => ({ postMessage: message => messages.push(message) }),
    document: { getElementById: id => elements.get(id), createElement: () => new Element() },
    window: { addEventListener: (_type, listener) => { receive = listener; } },
    performance: { now: () => 12 },
    setTimeout: callback => { timer = callback; return 1; }, clearTimeout: () => { timer = undefined; },
  });
  return {
    elements, messages, receive: data => receive({ data: { requestId: messages.at(-1)?.requestId, indexing: false, ...data } }),
    input: query => { elements.get('search').value = query; elements.get('search').emit('input'); },
    dispatch: () => { const callback = timer; timer = undefined; callback?.(); },
    toggle: () => { const checkbox = elements.get('all-workspaces'); checkbox.checked = !checkbox.checked; checkbox.emit('change'); },
    text: () => elements.get('sessions').textContent + elements.get('status').textContent,
  };
}

test('sidebar retains the existing Running indicator while only owned background work remains', () => {
  const ui = uiHarness();
  const show = (running, backgroundRunning) => ui.receive({ type: 'sessions', phase: 'ready', sessions: [
    { ...session('root'), workspaceKind: 'local', running, backgroundRunning },
  ] });
  show(true, false);
  assert.match(ui.text(), /Running/);
  show(false, true);
  assert.match(ui.text(), /Running/);
  show(false, 'invalid');
  assert.match(ui.text(), /Running/);
  show(false, false);
  assert.doesNotMatch(ui.text(), /Running/);
});

const emptyText = 'No matching titles, questions, or answers.';
for (const phase of ['debouncing', 'backend pending']) {
  test(`UI list updates and workspace toggle do not show empty results while ${phase}`, () => {
    const f = uiHarness();
    f.input('needle');
    if (phase === 'backend pending') {
      f.dispatch();
      assert.equal(f.messages.at(-1).query, 'needle');
      f.receive({ type: 'searching', query: 'needle' });
    }
    assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
    f.receive({ type: 'sessions', phase: 'ready', sessions: [{ ...session('title-only'), workspaceKind: 'local' }] });
    assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
    f.toggle();
    assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
    assert.match(f.text(), /Searching titles, questions, and answers/);
    f.receive({ type: 'searchResults', query: 'needle', items: [], hasMore: false });
    assert.equal(f.elements.get('sessions').textContent, emptyText);
  });
}

test('UI clears an earlier empty answer when the same query is entered again', () => {
  const f = uiHarness();
  f.input('needle'); f.dispatch();
  f.receive({ type: 'searchResults', query: 'needle', items: [], hasMore: false });
  assert.equal(f.elements.get('sessions').textContent, emptyText);
  f.input('needle');
  f.receive({ type: 'sessions', phase: 'ready', sessions: [] });
  f.toggle();
  assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
  assert.match(f.text(), /Searching titles, questions, and answers/);
});

test('UI renders final populated answers and backend hasMore without a local title fallback', () => {
  const f = uiHarness(); f.input('needle'); f.dispatch();
  f.receive({ type: 'searchResults', query: 'needle', hasMore: true,
    items: [{ ...session('answer', 'Backend result'), workspaceKind: 'local', snippet: 'A matching answer', titleMatch: false, seq: 1 }] });
  assert.match(f.text(), /Backend result/);
  assert.match(f.text(), /A matching answer/);
  assert.match(f.text(), /More matches exist/);
  assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
});

test('UI backend error is an error, never an empty answer', () => {
  const f = uiHarness(); f.input('needle'); f.dispatch();
  f.receive({ type: 'searchFailed', query: 'needle', text: 'Backend unavailable' });
  f.receive({ type: 'sessions', phase: 'ready', sessions: [] });
  assert.equal(f.elements.get('status').dataset.kind, 'error');
  assert.match(f.text(), /Backend unavailable/);
  assert.doesNotMatch(f.text(), /No matching titles, questions, or answers/);
});
