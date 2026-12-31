import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import * as chatUi from '../ui/chat/lib/index.js';

const require = createRequire(new URL('../ui/chat/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const extension = readFileSync(new URL('../vscode/src/extension.ts', import.meta.url), 'utf8');
const markup = extension.match(/<main id="output"[\s\S]*?<\/form>/)[0];
const goal = { id: 'g', revision: 3, objective: 'Review <img src=x>\ncarefully', phase: 'active',
  roundsStarted: 2, maxGoalRounds: 8, activation: 'armed' };
const agent = { id: 'a', kind: 'agent', label: 'Review', status: 'running' };

function fixture(t) {
  const dom = new JSDOM(markup, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());
  const posts = [];
  let state = { sessionId: 'original' };
  Object.assign(window, {
    dshCompanionChatUi: chatUi, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    acquireVsCodeApi: () => ({ getState: () => state, setState: next => { state = structuredClone(next); },
      postMessage: message => posts.push({ ...message }) }),
  });
  for (const script of ['transcript-state.js', 'scroll-diagnostics.js', 'main.js']) {
    const source = readFileSync(new URL(`../vscode/media/${script}`, import.meta.url), 'utf8');
    vm.runInContext(source, dom.getInternalVMContext(), { filename: script });
  }
  const receive = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const byId = id => document.getElementById(id);
  const panel = byId('background-panel');
  receive({ type: 'connected' });
  receive({ type: 'status', text: 'Connected' });
  byId('prompt').value = 'composer draft';
  posts.length = 0;
  return { window, document, byId, posts, receive, panel, toggle: byId('background-toggle'), status: byId('status'),
    get state() { return state; }, snapshot: goal => receive({ type: 'goalActivity', goal }),
    button: label => [...panel.querySelectorAll('button:not([hidden])')].find(b => b.textContent === label),
    ack: (requestId, kind, text) => receive({ type: 'goalActionResult', requestId, kind, text }) };
}

test('armed goal only replaces Connected and shares the existing toggle and panel', t => {
  const f = fixture(t);
  f.receive({ type: 'queue', items: [{ id: 'q', text: 'queued', textOnly: true, takeBackAvailable: true,
    images: [], sourceKind: 'user', placement: 'queued' }] });
  const send = f.byId('send');
  const mode = send.dataset.mode;
  f.receive({ type: 'backgroundActivity', items: [agent] });
  f.snapshot(goal);
  assert.equal(f.status.textContent, 'Continuing goal…');
  assert.equal(f.status.dataset.running, 'true');
  assert.notEqual(f.byId('composer').dataset.running, 'true');
  assert.equal(send.dataset.mode, mode);
  assert.equal(f.byId('queue').querySelector('.queue-text').textContent, 'queued');
  assert.match(f.toggle.getAttribute('aria-label'), /Goal active · Rounds 2\/8, 1 subagent/);
  assert.equal(f.toggle.firstElementChild.nextElementSibling.localName, 'svg');
  assert.equal(f.panel.hidden, true);
  f.toggle.click();
  assert.match(f.panel.firstElementChild.textContent, /Rounds 2\/8/);
  assert.equal(f.panel.querySelector('summary').textContent, goal.objective);
  f.panel.querySelector('summary').click();
  f.receive({ type: 'backgroundActivity', items: [] });
  assert.equal(f.panel.querySelector('details').open, true);
  assert.equal(f.panel.querySelector('img'), null);
  f.receive({ type: 'running', value: true });
  assert.equal(f.status.textContent, 'Running…');
  f.receive({ type: 'running', value: false });
  f.receive({ type: 'status', text: 'Review history.' });
  f.snapshot(goal);
  assert.equal(f.status.textContent, 'Review history.');
  assert.deepEqual(f.posts, []);
});

test('collapsed target shows live rounds and distinct glyphs with accessible state labels', t => {
  const f = fixture(t);
  const glyphs = new Set();
  let roundsStarted = 0;
  for (const [state, label] of [['armed', 'active'], ['paused', 'paused'], ['blocked', 'blocked'],
    ['disarmed', 'needs Resume'], ['unknown', 'activation unknown']]) {
    const change = ['paused', 'blocked'].includes(state) ? { phase: state } : { activation: state };
    f.snapshot({ ...goal, ...change, roundsStarted: ++roundsStarted });
    const indicator = f.toggle.firstElementChild;
    assert.equal(f.panel.hidden, true);
    assert.equal(indicator.dataset.goalState, state);
    assert.equal(indicator.textContent, `${roundsStarted}/8`);
    assert.equal(indicator.title, `Goal ${label} · Rounds ${roundsStarted}/8`);
    assert.ok(f.toggle.getAttribute('aria-label').includes(indicator.title));
    glyphs.add(indicator.querySelector('svg path').getAttribute('d'));
  }
  assert.equal(glyphs.size, 5);
});

test('inactive states never imply work; unknown activation is read-only', t => {
  const f = fixture(t);
  f.snapshot({ ...goal, activation: 'unknown' });
  f.toggle.click();
  assert.match(f.toggle.title, /unknown/);
  assert.equal(f.panel.querySelector('button:not([hidden])'), null);
  for (const [change, label] of [[{ phase: 'paused' }, /paused/], [{ activation: 'disarmed' }, /needs Resume/],
    [{ phase: 'blocked', blockedReason: { code: 'test', message: '<img> blocked' } }, /blocked/]]) {
    f.snapshot({ ...goal, ...change });
    assert.match(f.toggle.title, label);
    assert.equal(f.status.textContent, 'Connected');
    assert.equal(f.status.dataset.running, 'false');
    assert.equal(f.button('Pause'), undefined);
    f.button('Resume').click();
    const { requestId } = f.posts.at(-1);
    assert.deepEqual(f.posts.at(-1), { type: 'goalAction', requestId, id: goal.id, revision: 3, action: 'resume' });
    f.ack(requestId, 'success');
  }
  assert.match(f.panel.textContent, /<img> blocked/);
  assert.equal(f.panel.querySelector('img'), null);
  f.receive({ type: 'backgroundActivity', items: [agent] });
  assert.equal(f.status.textContent, 'Subagent running…');
  f.snapshot({ ...goal, phase: 'complete' });
  assert.equal(f.panel.children.length, 1);
  assert.doesNotMatch(f.toggle.title, /Goal/);
  f.receive({ type: 'backgroundActivity', items: [] });
  assert.equal(f.toggle.hidden, true);
});

test('inline edit keeps the draft and original revision across updates and failures', t => {
  const f = fixture(t);
  f.snapshot(goal);
  f.toggle.click();
  f.button('Edit').click();
  const editor = f.panel.querySelector('textarea');
  assert.equal(editor.value, goal.objective);
  editor.value = '  ';
  editor.dispatchEvent(new f.window.Event('input'));
  assert.equal(f.button('Save').disabled, true);
  editor.value = 'private\ndraft';
  editor.dispatchEvent(new f.window.Event('input'));
  editor.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  f.snapshot({ ...goal, revision: 4, objective: 'changed remotely' });
  f.receive({ type: 'backgroundActivity', items: [agent] });
  assert.equal(f.document.activeElement, editor);
  f.toggle.click();
  f.toggle.click();
  assert.deepEqual(f.posts, []);
  f.button('Save').click();
  const { requestId } = f.posts[0];
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.posts[0], { type: 'goalAction', requestId, action: 'edit', id: 'g', revision: 3, objective: 'private\ndraft' });
  f.ack('other', 'success');
  f.ack(requestId, 'invalid');
  f.ack(requestId, 'success', {});
  assert.equal(editor.readOnly, true);
  f.ack(requestId, 'error', 'Conflict <img>');
  assert.equal(editor.readOnly, false);
  assert.equal(editor.value, 'private\ndraft');
  assert.match(f.panel.textContent, /Conflict <img>/);
  assert.equal(f.panel.querySelector('img'), null);
  f.button('Cancel').click();
  f.button('Edit').click();
  assert.equal(editor.value, 'changed remotely');
  f.button('Save').click();
  assert.equal(f.posts.at(-1).revision, 4);
  f.ack(f.posts.at(-1).requestId, 'success');
  assert.equal(editor.hidden, true);
  assert.equal(f.byId('prompt').value, 'composer draft');
  assert.doesNotMatch(JSON.stringify(f.state), /private/);
});

test('invalid snapshots are atomic; pause and clear await matching host results', t => {
  const f = fixture(t);
  f.snapshot(goal);
  f.toggle.click();
  for (const bad of [{ id: '' }, { revision: 0 }, { revision: 2 }, { phase: 'bad' }, { activation: 'bad' },
    { objective: {} }, { roundsStarted: -1 }, { maxGoalRounds: Infinity }, { blockedReason: { code: 'x' } }]) {
    f.snapshot({ ...goal, objective: 'invalid', ...bad });
    assert.equal(f.panel.querySelector('summary').textContent, goal.objective);
  }
  f.button('Pause').click();
  f.button('Clear').click();
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].action, 'pause');
  f.ack(f.posts[0].requestId, 'success');
  f.button('Clear').click();
  assert.equal(f.posts[1].action, 'clear');
  f.ack(f.posts[1].requestId, 'cancelled');
  assert.equal(f.button('Clear').disabled, false);
  f.snapshot(null);
  assert.equal(f.toggle.hidden, true);
  assert.equal(f.status.textContent, 'Connected');
});

test('reconnect preserves a draft but disables goal mutations until the backend is ready', t => {
  const f = fixture(t);
  f.snapshot(goal);
  f.toggle.click();
  f.button('Edit').click();
  const editor = f.panel.querySelector('textarea');
  editor.value = 'draft before disconnect';
  f.receive({ type: 'backendConnection', phase: 'disconnected', ready: false });
  assert.equal(f.status.textContent, 'Reconnecting to DSH…');
  assert.equal(f.button('Save').disabled, true);
  f.button('Save').click();
  assert.deepEqual(f.posts, []);
  f.receive({ type: 'backendConnection', phase: 'connected', ready: true });
  assert.equal(f.button('Save').disabled, false);
  assert.equal(editor.value, 'draft before disconnect');
  f.snapshot({ ...goal, id: 'replacement' });
  assert.equal(editor.isConnected, false);
  assert.equal(f.panel.querySelector('textarea').hidden, true);
});

test('restored snapshots start collapsed and do not inherit drafts or late results', t => {
  const f = fixture(t);
  for (const event of [{ type: 'resetTranscript' }, { type: 'session', sessionId: 'other' },
    { type: 'forkDraft', draft: { sourceSessionId: 'other', atSeq: 1 } }]) {
    f.snapshot(goal);
    assert.equal(f.panel.hidden, true);
    f.toggle.click();
    f.button('Edit').click();
    f.panel.querySelector('textarea').value = 'private';
    f.button('Save').click();
    const { requestId } = f.posts.at(-1);
    f.receive(event);
    assert.equal(f.toggle.hidden, true);
    assert.equal(f.panel.textContent, '');
    f.snapshot(goal);
    f.ack(requestId, 'error', 'late');
    assert.doesNotMatch(f.panel.textContent, /late/);
    assert.equal(f.panel.querySelector('textarea').hidden, true);
  }
});
