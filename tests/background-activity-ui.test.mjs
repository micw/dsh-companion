import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import * as chatUi from '../ui/chat/lib/index.js';

const require = createRequire(new URL('../ui/chat/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const media = name => readFileSync(new URL(`../vscode/media/${name}`, import.meta.url), 'utf8');
const extension = readFileSync(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
const markup = extension.match(/<main id="output"[\s\S]*?<\/form>/)[0];
const now = 1700000000000;
const agent = { id: 'a', kind: 'agent', label: 'Review', status: 'running', startedAt: now };
const command = { id: 'c', kind: 'command', label: 'test', status: 'running', startedAt: now - 65000, canFollow: true };
const job = { ...command, id: 'j', kind: 'job' };
const watch = id => ({ type: 'watchBackgroundOutput', id });

// Run the actual shell against its editor markup, including restore and teardown.
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const dom = new JSDOM(markup, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const posts = [];
  const byId = id => document.getElementById(id);
  let state = { sessionId: 'original', disclosurePolicyVersion: 1, disclosures: { 'turn:1': true } };
  Object.assign(window, { Date, setInterval, clearInterval, setTimeout, clearTimeout,
    dshCompanionChatUi: chatUi, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    acquireVsCodeApi: () => ({ getState: () => state, setState: next => { state = structuredClone(next); },
      postMessage: message => posts.push({ ...message }) }),
  });
  for (const script of ['transcript-state.js', 'scroll-diagnostics.js', 'main.js']) {
    vm.runInContext(media(script), dom.getInternalVMContext(), { filename: script });
  }
  t.after(() => window.close());
  const receive = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  receive({ type: 'connected' });
  byId('prompt').value = 'draft';
  receive({ type: 'queue', items: [{ id: 'q', text: 'queued', textOnly: true, takeBackAvailable: true,
    images: [], sourceKind: 'user', placement: 'queued' }] });
  posts.length = 0;
  return { window, document, get state() { return state; }, posts, receive, toggle: byId('background-toggle'), panel: byId('background-panel'),
    prompt: byId('prompt'), status: byId('status'), queue: byId('queue'),
    snapshot: (...items) => receive({ type: 'backgroundActivity', items }),
    output: (id, text) => receive({ type: 'backgroundOutput', id, text }) };
}

test('goal commands bypass Queue and Steer, match acknowledgements and display only plain text', t => {
  const f = fixture(t);
  const result = f.document.getElementById('goal-result');
  const submit = () => {
    f.prompt.dispatchEvent(new f.window.Event('input'));
    f.document.getElementById('composer').dispatchEvent(new f.window.Event('submit', { cancelable: true }));
  };
  f.receive({ type: 'running', value: true });
  f.prompt.value = '  /goal resume  ';
  submit();
  const command = f.posts.at(-1);
  assert.equal(command.type, 'goalCommand');
  assert.equal(command.text, '/goal resume');
  assert.doesNotMatch(f.queue.textContent, /goal/);
  assert.equal(f.prompt.readOnly, true);
  f.receive({ type: 'goalResult', requestId: 'stale', kind: 'success' });
  assert.equal(f.prompt.readOnly, true);
  f.receive({ type: 'goalResult', requestId: command.requestId, kind: 'error', text: 'Not accepted' });
  assert.equal(f.prompt.readOnly, false);
  assert.equal(f.prompt.value, '  /goal resume  ');
  submit();
  f.receive({ type: 'goalResult', requestId: f.posts.at(-1).requestId, kind: 'success', text: 'Goal resumed\n<img src=x>' });
  assert.equal(f.prompt.value, '');
  assert.equal(result.hidden, false);
  assert.match(result.textContent, /Goal resumed/);
  assert.equal(result.querySelector('img'), null);
  f.document.getElementById('goal-dismiss').click();
  assert.equal(result.hidden, true);
  assert.deepEqual(f.posts.map(p => p.type), ['goalCommand', 'goalCommand']);
});

test('only idle status yields to active subagents and jobs without locking the composer', t => {
  const f = fixture(t);
  f.receive({ type: 'status', text: 'Connected' });
  f.snapshot(agent);
  assert.equal(f.status.textContent, 'Subagent running…');
  assert.equal(f.status.dataset.running, 'true');
  assert.notEqual(f.document.getElementById('composer').dataset.running, 'true');
  f.receive({ type: 'running', value: true });
  assert.equal(f.status.textContent, 'Running…');
  f.receive({ type: 'running', value: false });
  assert.equal(f.status.textContent, 'Subagent running…');
  f.receive({ type: 'status', text: 'Connected' });
  assert.equal(f.status.textContent, 'Subagent running…');
  f.snapshot(command);
  assert.equal(f.status.textContent, 'Background job running…');
  f.snapshot();
  assert.equal(f.status.textContent, 'Connected');
  assert.equal(f.status.dataset.running, 'false');
});

test('session snapshots and history paging cannot overwrite activity or warnings', t => {
  const f = fixture(t);
  f.receive({ type: 'status', text: 'Connected' });
  f.snapshot(agent);
  // DshClient publishes running and historyState together on each Session update.
  let batchId = 0;
  const session = running => f.receive({ type: 'batch', batchId: ++batchId, trace: false, messages: [
    { type: 'running', value: running }, { type: 'historyState', hasMore: true },
  ] });
  session(true);
  assert.equal(f.status.textContent, 'Running…');
  session(false);
  assert.equal(f.status.textContent, 'Subagent running…');
  assert.equal(f.status.dataset.running, 'true');
  f.snapshot(command);
  f.receive({ type: 'historyState', hasMore: false });
  assert.equal(f.status.textContent, 'Background job running…');
  f.receive({ type: 'status', text: 'Review history before sending again.' });
  f.receive({ type: 'historyState', hasMore: false });
  assert.equal(f.status.textContent, 'Review history before sending again.');
});

test('actionable statuses take priority over background counts and elapsed time', t => {
  const f = fixture(t);
  f.prompt.focus();
  f.receive({ type: 'status', text: 'Connected' });
  f.snapshot(agent, command, job);
  assert.equal(f.status.textContent, 'Background activity…');
  assert.equal(f.status.dataset.running, 'true');
  assert.equal(f.toggle.hidden, false);
  assert.equal(f.toggle.querySelectorAll('svg').length, 2);
  assert.match(f.toggle.getAttribute('aria-label'), /1 subagent, 2 terminal tasks/);
  assert.equal(f.panel.hidden, true);
  f.receive({ type: 'status', text: 'Review history before sending again.' });
  f.toggle.click();
  assert.equal(f.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(f.panel.querySelectorAll('button').length, 2);
  assert.match(f.panel.textContent, /Running · 1:05/);
  t.mock.timers.tick(1000);
  assert.match(f.panel.textContent, /Running · 1:06/);
  f.snapshot({ ...agent, status: 'stopping' }, command);
  assert.match(f.panel.textContent, /Stopping · 0:01/);
  assert.equal(f.status.textContent, 'Review history before sending again.');
  assert.equal(f.document.activeElement, f.prompt);
  assert.equal(f.prompt.value, 'draft');
  assert.equal(f.queue.querySelector('.queue-text').textContent, 'queued');
  assert.deepEqual(f.posts, []);
});

test('only one explicit watcher follows cumulative plain text across stable row updates', t => {
  const f = fixture(t);
  f.snapshot(command, job, { ...agent, canFollow: true });
  f.toggle.click();
  const [first, second] = f.panel.querySelectorAll('button');
  assert.equal(f.panel.querySelectorAll('button').length, 2);
  f.output('c', 'unsolicited');
  assert.equal(f.panel.querySelector('pre'), null);
  first.focus();
  first.click();
  const pre = f.panel.querySelector('pre');
  f.output('c', 'old');
  f.snapshot(job, { ...command, label: '<img>', detail: '<script>', status: 'stopping' }, agent);
  assert.equal(f.document.activeElement, first);
  assert.equal(f.panel.querySelector('pre'), pre);
  assert.equal(pre.textContent, 'old');
  f.output('c', '<a href="command:test">literal</a>');
  f.output('c', 42);
  assert.equal(pre.textContent, '<a href="command:test">literal</a>');
  assert.equal(f.panel.querySelector('img, script, a'), null);
  second.click();
  f.output('c', 'stale');
  assert.equal(pre.textContent, '');
  f.output('j', 'latest');
  assert.equal(pre.textContent, 'latest');
  second.click();
  assert.equal(f.panel.querySelector('pre'), null);
  first.click();
  f.toggle.click();
  f.toggle.click();
  assert.equal(f.panel.querySelector('pre'), null);
  assert.deepEqual(f.posts, ['c', 'j', null, 'c', null].map(watch));
});

test('invalid snapshots are atomic; losing follow capability or removing a task unwatches', t => {
  const f = fixture(t);
  f.snapshot(command);
  f.toggle.click();
  const follow = f.panel.querySelector('button');
  follow.focus();
  follow.click();
  for (const bad of [null, command, { ...agent, kind: 'other' }, { ...agent, status: 'done' },
    { ...agent, startedAt: NaN }, { ...agent, canFollow: 'yes' }, { ...agent, label: {} }]) f.snapshot(command, bad);
  assert.equal(f.panel.children.length, 1);
  assert.deepEqual(f.posts, [watch('c')]);
  f.snapshot({ ...command, canFollow: false });
  follow.click();
  assert.equal(f.document.activeElement, f.toggle);
  assert.equal(f.panel.querySelector('button, pre'), null);
  f.snapshot(command);
  f.panel.querySelector('button').click();
  f.snapshot();
  assert.equal(f.panel.hidden, true);
  assert.equal(f.toggle.hidden, true);
  assert.deepEqual(f.posts, ['c', null, 'c', null].map(watch));
});

test('short terminal tasks never flash; deadlines expire without another host snapshot', t => {
  const f = fixture(t);
  const short = { ...command, startedAt: now };
  const longer = { ...job, startedAt: now };
  f.snapshot(short, longer);
  assert.equal(f.toggle.hidden, true);
  t.mock.timers.tick(1000);
  f.snapshot(agent, longer);
  assert.equal(f.toggle.hidden, false);
  f.toggle.click();
  t.mock.timers.tick(999);
  assert.equal(f.panel.children.length, 1);
  t.mock.timers.tick(1);
  assert.equal(f.panel.children.length, 2);
  assert.equal(f.panel.querySelectorAll('button').length, 1);
  f.snapshot({ ...short, startedAt: Date.now() });
  f.receive({ type: 'resetTranscript' });
  t.mock.timers.tick(3000);
  assert.equal(f.toggle.hidden, true);
  assert.deepEqual(f.posts, []);
});

test('reset, session change, fork and teardown release output; restored rows stay collapsed', t => {
  const f = fixture(t);
  for (const event of [{ type: 'resetTranscript' }, { type: 'session', sessionId: 'other' },
    { type: 'forkDraft', draft: { sourceSessionId: 'other', atSeq: 1 } }]) {
    f.snapshot(command);
    assert.equal(f.panel.hidden, true);
    f.toggle.click();
    f.panel.querySelector('button').click();
    f.output('c', 'private');
    f.receive(event);
    assert.equal(f.toggle.hidden, true);
    assert.equal(f.panel.textContent, '');
    assert.deepEqual(f.posts.filter(p => p.type === 'watchBackgroundOutput').slice(-2), [watch('c'), watch(null)]);
    f.output('c', 'late');
  }
  assert.deepEqual(f.state.disclosures, { 'turn:1': true });
  assert.doesNotMatch(JSON.stringify(f.state), /private|late|background/i);
  f.snapshot(command, { ...job, startedAt: now });
  f.toggle.click();
  f.panel.querySelector('button').click();
  f.window.dispatchEvent(new f.window.Event('beforeunload'));
  t.mock.timers.tick(3000);
  assert.deepEqual(f.posts.at(-1), watch(null));
  assert.equal(f.panel.children.length, 1);
});
