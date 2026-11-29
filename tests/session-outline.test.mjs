import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { readIndexedSessionOutline } from '../vscode/out/sessionOutline.js';

const heading = (seq, text, depth = 1, ordinal = 0) => ({ kind: 'heading', seq, ordinal, depth, text });
const ready = (entries, rest = {}) => ({ status: 'ready', entries, ...rest });

test('reads all indexed pages at a fixed generation and groups inherited history', async () => {
  const requests = [];
  const pages = [
    ready([heading(1, 'Original prompt', 0)], { inheritedThrough: 8, nextCursor: 'first' }),
    ready([heading(8, 'Source heading'), { kind: 'fork', seq: 9 }, heading(10, 'Fork heading')], { inheritedThrough: 8 }),
  ];
  const result = await readIndexedSessionOutline(async request => {
    requests.push(request);
    return pages.shift();
  }, new AbortController().signal);
  assert.deepEqual(requests, [{ limit: 100 }, { limit: 100, cursor: 'first' }]);
  assert.deepEqual(result, { fork: true, phase: 'complete', inherited: [
    { id: '1:0', text: 'Original prompt', level: 0 }, { id: '8:0', text: 'Source heading', level: 1 },
  ], current: [{ id: '10:0', text: 'Fork heading', level: 1 }] });
});

test('surfaces indexing and keeps known entries if a later page becomes stale or invalid', async () => {
  const signal = new AbortController().signal;
  assert.equal((await readIndexedSessionOutline(async () => ({ status: 'indexing' }), signal)).phase, 'indexing');
  for (const failure of [{ status: 'indexing' }, ready([heading(2, 'Invalid depth', 7)]), ready([], { nextCursor: 'repeat' })]) {
    const pages = [ready([heading(1, 'Kept')], { nextCursor: 'repeat' }), failure];
    const result = await readIndexedSessionOutline(async () => pages.shift(), signal);
    assert.equal(result.phase, 'partial');
    assert.deepEqual(result.current.map(item => item.text), ['Kept']);
  }
});

test('the page safety limit never labels a truncated outline complete', async () => {
  let requests = 0;
  const result = await readIndexedSessionOutline(async () => {
    requests++;
    return ready([heading(requests, `Heading ${requests}`)], { nextCursor: `next-${requests}` });
  }, new AbortController().signal);
  assert.equal(requests, 128);
  assert.equal(result.current.length, requests);
  assert.equal(result.phase, 'partial');
});

test('abort after the first request prevents fetching another page or publishing a partial result', async () => {
  const controller = new AbortController();
  let requests = 0;
  await assert.rejects(readIndexedSessionOutline(async () => {
    requests++;
    controller.abort();
    return ready([heading(1, 'Discarded')], { nextCursor: 'next' });
  }, controller.signal), { name: 'AbortError' });
  assert.equal(requests, 1);
});

const sidebar = await readFile(new URL('../vscode/media/sessions.js', import.meta.url), 'utf8');

class Element {
  constructor(tag) { this.tag = tag; }
  children = [];
  dataset = {};
  handlers = {};
  open = false;
  value = '';
  checked = false;
  setAttribute() {}
  addEventListener(type, fn) { this.handlers[type] = fn; }
  append(...elements) { this.children.push(...elements); }
  replaceChildren(...elements) { this.children = elements; }
  toggle(open) { this.open = open; this.handlers.toggle(); }
}

test('rows are passive until expanded, retain identity on list refresh, and discard stale reads', () => {
  const ids = new Map(['search', 'all-workspaces', 'status', 'sessions'].map(id => [id, new Element(id)]));
  const messages = [];
  let receive;
  vm.runInNewContext(sidebar, {
    acquireVsCodeApi: () => ({ postMessage: message => messages.push(message) }),
    document: { getElementById: id => ids.get(id), createElement: tag => new Element(tag) },
    window: { addEventListener: (_type, handler) => { receive = handler; } },
  });
  const send = data => receive({ data });
  const session = sessionId => ({ sessionId, title: sessionId, workspaceKind: 'local', running: false,
    completed: true, blank: false, updatedAt: Date.now() });
  const refresh = (...sessionIds) => send({ type: 'sessions', phase: 'ready', sessions: sessionIds.map(session) });
  refresh('first', 'second');
  const [first, second] = ids.get('sessions').children.map(row => row.children[1]);
  const disclosure = row => row.children[0].children[0];
  const secondToggle = disclosure(ids.get('sessions').children[1]);
  assert.equal(secondToggle.className, 'session-toggle');
  assert.equal(secondToggle.textContent, undefined);
  assert.equal(first.hidden, true);
  assert.equal(second.hidden, true);
  assert.deepEqual(messages.map(message => message.type), ['ready']);
  secondToggle.handlers.click();
  const { requestId } = messages.at(-1);
  assert.equal(messages.at(-1).sessionId, 'second');
  assert.equal(messages.at(-1).expanded, true);
  refresh('second', 'first');
  assert.equal(ids.get('sessions').children[0].children[1], second);
  const item = { id: '0:0', level: 0, text: '<b>Plain text</b>' };
  send({ type: 'outline', sessionId: 'second', requestId, phase: 'complete', fork: true, inherited: [item], current: [] });
  const inherited = second.children[0];
  assert.equal(inherited.open, false);
  inherited.toggle(true);
  assert.equal(inherited.children[1].children[0].textContent, item.text);
  secondToggle.handlers.click();
  assert.equal(messages.at(-1).expanded, false);
  secondToggle.handlers.click();
  send({ type: 'outline', sessionId: 'second', requestId, phase: 'complete', fork: true, inherited: [item], current: [] });
  assert.equal(second.children[0].textContent, 'Loading outline…');
  refresh('first');
  assert.equal(messages.at(-1).expanded, false);
  assert.equal(messages.some(message => message.type === 'openSession'), false);
  refresh('second', 'first');
  assert.equal(ids.get('sessions').children[0].children[1].hidden, true);
});
