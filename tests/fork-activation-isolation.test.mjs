import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Execute the production closures without importing the extension (or connecting to DSH).
const source = await readFile(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
const require = createRequire(new URL('../vscode/package.json', import.meta.url));
const ts = require('typescript');
function compile(text) {
  return ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
}
const activationStart = source.indexOf('  const activateForkDraft = async');
const activationEnd = source.indexOf('  const viewState', activationStart);
assert.ok(activationStart >= 0 && activationEnd > activationStart, 'production activation closure exists');
const activation = compile(`let activating = false; let activationChildId;\n${source.slice(activationStart, activationEnd)}\nglobalThis.activate = activateForkDraft;`);
const serializerStart = source.indexOf('      async deserializeWebviewPanel');
const serializerEnd = source.indexOf('\n      },', serializerStart);
assert.ok(serializerStart >= 0 && serializerEnd > serializerStart, 'production serializer method exists');
const serializer = compile(`const serializer = {${source.slice(serializerStart, serializerEnd + '\n      },'.length)}}; globalThis.deserialize = serializer.deserializeWebviewPanel;`);
const draft = { draftId: 'draft-1', sourceSessionId: 'source', atSeq: 12, sourceTitle: 'Original' };
const message = { type: 'submit', requestId: 'request-1', text: 'Only the new prompt', mode: 'steer' };
const plain = value => JSON.parse(JSON.stringify(value));
function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture({ prepare, persist } = {}) {
  const events = []; const posts = []; const configurations = []; const storage = new Map();
  const sourcePending = [{ id: 'source-future', text: 'Never execute in child', status: 'pending', seq: 30 }];
  const originalPending = structuredClone(sourcePending);
  const childPending = structuredClone(sourcePending);
  const sourceClient = {
    async forkAt(atSeq) { events.push(['fork', atSeq]); return 'child-1'; },
    async prepareForkChild(childId, atSeq) {
      events.push(['prepare', childId, atSeq]);
      if (prepare) await prepare();
      childPending.length = 0;
    },
    dispose() { events.push(['dispose-source']); },
  };
  const context = { workspaceState: {
    get: key => storage.get(key),
    async update(key, value) {
      events.push(['persist', key, plain(value)]);
      if (persist) await persist(key, value);
      storage.set(key, value);
    },
  } };
  const panel = {};
  const sandbox = {
    context, panel, initialForkDraft: draft, ready: Promise.resolve(sourceClient), disposed: false,
    runtimeControl: {}, sessionTree: {}, runtimeProgress: {},
    isForkChildId: value => typeof value === 'string' && value.length > 0,
    isChatEditorState: value => value !== null && typeof value === 'object',
    isProvisionalForkTitle: value => value !== null && typeof value === 'object' && typeof value.title === 'string',
    post: (_panel, value) => posts.push(plain(value)),
    configureChatEditor: (...args) => { events.push(['configure', args[5]]); configurations.push(args); },
    unsubscribeProgress() {}, receive: { dispose() {} }, viewState: { dispose() {} }, messenger: { dispose() {} },
    panelsBySessionId: new Map(), panelMessengers: new Map(), panelFileLinks: new Map(), cancelCurrentRender() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(activation, sandbox);
  vm.runInContext(serializer, sandbox);
  return { sandbox, events, posts, configurations, storage, sourcePending, childPending,
    activate: (input = message) => sandbox.activate(input),
    restore: state => sandbox.deserialize(panel, state),
    assertSourceUnchanged: () => assert.deepEqual(sourcePending, originalPending),
  };
}

test('restoring a duplicate bound tab disposes it and focuses the existing tab only when active', async () => {
  for (const active of [true, false]) {
    const f = fixture();
    const calls = [];
    f.sandbox.panelsBySessionId.set('existing', { viewColumn: 2, reveal: (...args) => calls.push(args) });
    Object.assign(f.sandbox.panel, { active, dispose: () => calls.push('dispose') });
    await f.restore({ sessionId: 'existing' });
    assert.deepEqual(calls, active ? ['dispose', [2, false]] : ['dispose']);
    assert.equal(f.configurations.length, 0);
  }
});

test('fork activation persists and isolates the child before configuring exactly one queued initial prompt', async () => {
  const f = fixture();
  await f.activate();
  assert.deepEqual(f.events.slice(0, 5), [
    ['fork', 12], ['persist', 'forkDraftChild:draft-1', 'child-1'],
    ['prepare', 'child-1', 12], ['persist', 'forkOutlineCut:child-1', 12], ['persist', 'forkInboxPrepared:child-1', true],
  ]);
  assert.equal(f.events.at(-1)[0], 'configure');
  assert.equal(f.configurations.length, 1);
  const args = f.configurations[0];
  assert.equal(args[5], 'child-1');
  assert.equal(args[6], undefined);
  assert.deepEqual(plain(args[7]), { ...message, mode: 'queue' });
  assert.notEqual(args[7], message);
  assert.equal(message.mode, 'steer');
  assert.deepEqual(f.childPending, []);
  f.assertSourceUnchanged();
});

test('failed preparation sends no prompt and retry reuses the same persisted child', async () => {
  let attempts = 0;
  const f = fixture({ prepare: async () => { if (++attempts === 1) throw new Error('Isolation unavailable'); } });
  await f.activate();
  assert.equal(f.storage.get('forkDraftChild:draft-1'), 'child-1');
  assert.equal(f.storage.has('forkInboxPrepared:child-1'), false);
  assert.equal(f.storage.has('forkOutlineCut:child-1'), false);
  assert.equal(f.configurations.length, 0);
  assert.ok(f.posts.some(post => post.type === 'submissionFailed' && post.requestId === message.requestId));
  f.assertSourceUnchanged();
  await f.activate();
  assert.equal(f.events.filter(event => event[0] === 'fork').length, 1);
  assert.equal(f.events.filter(event => event[0] === 'prepare').length, 2);
  assert.equal(f.configurations.length, 1);
  f.assertSourceUnchanged();
});

test('a restored unprepared candidate is prepared again without forking a second child', async () => {
  const f = fixture();
  f.storage.set('forkDraftChild:draft-1', 'child-1');
  await f.activate();
  assert.equal(f.events.some(event => event[0] === 'fork'), false);
  assert.deepEqual(f.events.slice(0, 4), [
    ['persist', 'forkDraftChild:draft-1', 'child-1'], ['prepare', 'child-1', 12],
    ['persist', 'forkOutlineCut:child-1', 12], ['persist', 'forkInboxPrepared:child-1', true],
  ]);
  assert.equal(f.configurations.length, 1);
  assert.equal(f.configurations[0][5], 'child-1');
  f.assertSourceUnchanged();
});

test('failed child persistence prevents preparation and in-memory identity survives retry', async () => {
  let attempts = 0;
  const f = fixture({ persist: async key => {
    if (key === 'forkDraftChild:draft-1' && ++attempts === 1) throw new Error('Storage unavailable');
  } });
  await f.activate();
  assert.equal(f.storage.has('forkDraftChild:draft-1'), false);
  assert.equal(f.events.some(event => event[0] === 'prepare'), false);
  assert.equal(f.configurations.length, 0);
  await f.activate();
  assert.equal(f.events.filter(event => event[0] === 'fork').length, 1);
  assert.equal(f.storage.get('forkDraftChild:draft-1'), 'child-1');
  assert.equal(f.configurations.length, 1);
  f.assertSourceUnchanged();
});

test('disposal while preparation awaits never configures or submits to a child or source', async () => {
  const entered = gate(); const release = gate();
  const f = fixture({ prepare: async () => { entered.resolve(); await release.promise; } });
  const pending = f.activate();
  await entered.promise;
  f.sandbox.disposed = true;
  release.resolve();
  await pending;
  assert.equal(f.storage.get('forkInboxPrepared:child-1'), true);
  assert.equal(f.configurations.length, 0);
  f.assertSourceUnchanged();
});

for (const marker of [undefined, false, true]) {
  test(`serializer only binds a persisted candidate when the prepared marker is true (${marker})`, async () => {
    const f = fixture();
    f.storage.set('forkDraftChild:draft-1', 'child-1');
    if (marker !== undefined) f.storage.set('forkInboxPrepared:child-1', marker);
    await f.restore({ forkDraft: draft });
    assert.equal(f.configurations.length, 1);
    const args = f.configurations[0];
    assert.equal(args[5], marker === true ? 'child-1' : undefined);
    assert.deepEqual(args[6], marker === true ? undefined : draft);
    assert.equal(args[7], undefined, 'restore never resubmits a prompt');
    assert.equal(f.events.some(event => event[0] === 'prepare' || event[0] === 'fork'), false);
    f.assertSourceUnchanged();
  });
}

for (const restored of [false, true]) {
  test(`Webview fields cannot replace the host fork receipt target (restored: ${restored})`, async () => {
    const f = fixture();
    if (restored) f.storage.set('forkDraftChild:draft-1', 'child-1');
    await f.activate({ ...message, childId: 'foreign-child', sessionId: 'foreign-child', sourceSessionId: 'foreign-source', atSeq: 99 });
    assert.deepEqual(f.events.find(event => event[0] === 'prepare'), ['prepare', 'child-1', 12]);
    assert.equal(f.configurations[0][5], 'child-1');
    f.assertSourceUnchanged();
  });
}
