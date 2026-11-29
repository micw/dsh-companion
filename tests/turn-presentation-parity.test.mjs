import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { DshClient } from '../vscode/out/dshClient.js';
import { TranscriptPresenter, createMarkdownRenderer } from '../ui/chat/lib/index.js';
const require = createRequire(new URL('../ui/chat/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const record = (seq, type, data) => ({ type: 'event', event: { seq, type, data, time: seq } });
const durable = [
  record(1, 'turn/start', { turn: 1 }), record(2, 'step/start', { turn: 1, step: 1 }),
  record(3, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Prompt' }] }),
  record(4, 'tool/call', { turn: 1, callId: 'first', name: 'read', arguments: { file_path: 'first.ts' } }),
  record(5, 'tool/result', { turn: 1, message: { source: { callId: 'first' }, content: [{ content: 'First result' }] } }),
  record(6, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Intermediate text' }] } }),
  record(7, 'step/start', { turn: 1, step: 2 }),
  record(8, 'tool/call', { turn: 1, callId: 'second', name: 'read', arguments: { file_path: 'second.ts' } }),
  record(9, 'assistant/message', { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Final text' }] } }),
  record(10, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
];
function fixture() {
  const dom = new JSDOM('<main></main>'); const root = dom.window.document.querySelector('main');
  const view = new TranscriptPresenter(root, { markdown: createMarkdownRenderer(), manageScroll: false });
  const events = [];
  const sink = new Proxy({}, { get(_target, type) { return (...args) => { const event = { type, args }; events.push(event); view.event(event); }; } });
  const catalog = { default: { provider: 'fixture', model: 'fixture' }, routableProviders: ['fixture'], groups: [], failures: [] };
  const client = Reflect.construct(DshClient, [undefined, sink, catalog, { requestAliases: new Map(), disposers: [], graph: { connection: { state: { getSnapshot: () => 'connected', subscribe: () => () => {} } } } }]);
  const receive = (entry, restored = false) => Reflect.get(client, 'receiveHistoryRecord').call(client, entry, restored);
  const chunk = value => Reflect.get(client, 'receiveCanonicalEntry').call(client, { type: 'transient', event: { type: 'assistant/live-chunk', time: 5,
    data: { attemptId: 'attempt', turn: 1, step: 1, chunk: value } } }, false);
  const layout = () => [...root.children].filter(node => node.classList.contains('turn-process') || node.classList.contains('message')).map(node => node.classList.contains('turn-process')
    ? { kind: 'process', calls: [...node.querySelectorAll('[data-call-id]')].map(row => row.dataset.callId) }
    : { kind: node.dataset.role, text: node.querySelector('.body').textContent.trim() });
  return { dom, root, view, events, receive, chunk, layout, close() { view.dispose(); dom.window.close(); } };
}

test('actual DSH sink joins adjacent process work and splits around intermediate text equally live and restored', () => {
  const live = fixture(); const restored = fixture();
  try {
    for (const entry of durable) restored.receive(entry, true);
    for (const entry of durable) {
      if (entry.event.seq === 4) {
        live.chunk({ type: 'reasoning', text: 'Planning without assistant text' });
        assert.equal(live.root.querySelectorAll('.message.assistant').length, 0, 'reasoning-only start must not invent an empty text boundary');
      }
      if (entry.event.seq === 6) live.chunk({ type: 'text', text: 'Intermediate text' });
      live.receive(entry, false);
    }
    live.view.flush(); restored.view.flush();
    const expected = [
      { kind: 'user', text: 'Prompt' }, { kind: 'process', calls: ['first'] },
      { kind: 'assistant', text: 'Intermediate text' }, { kind: 'process', calls: ['second'] },
      { kind: 'assistant', text: 'Final text' },
    ];
    assert.deepEqual(live.layout(), expected);
    assert.deepEqual(restored.layout(), expected);
    assert.ok(restored.events.some(event => event.type === 'history' && event.args[0] === 'assistant' && event.args[3] === undefined),
      'fixture covers the real history sink omitting explicit Turn metadata');
  } finally { live.close(); restored.close(); }
});


test('bounded restored window without turn/start still splits around turnless assistant history', () => {
  const f = fixture();
  try {
    for (const entry of durable.filter(entry => entry.event.seq >= 4 && entry.event.seq <= 8)) f.receive(entry, true);
    assert.deepEqual(f.layout(), [
      { kind: 'process', calls: ['first'] },
      { kind: 'assistant', text: 'Intermediate text' },
      { kind: 'process', calls: ['second'] },
    ]);
  } finally { f.close(); }
});
