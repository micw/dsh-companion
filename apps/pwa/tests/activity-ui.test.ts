import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { build } from 'esbuild';
import { renderActivity } from '../src/activity';
test('activity stays between transcript and composer and does not overwrite notices', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const doc = new JSDOM(html).window.document;
  const root = doc.getElementById('activity')!;
  assert.equal(root.previousElementSibling?.id, 'chat-frame');
  assert.equal(root.nextElementSibling?.id, 'queue-preview');
  assert.equal(root.getAttribute('aria-live'), 'polite');
  doc.getElementById('status')!.textContent = 'Authentication error requiring attention';
  renderActivity(root, { state: 'tools', text: 'Running <script>private</script>', busy: true });
  assert.equal(root.dataset.state, 'tools');
  const labelNode = root.querySelector('[data-activity-label]')!.firstChild;
  renderActivity(root, { state: 'tools', text: 'Running <script>private</script>', busy: true });
  assert.equal(root.querySelector('[data-activity-label]')!.firstChild, labelNode, 'unchanged activity preserves the live-region text node');
  assert.equal(root.querySelector('script'), null);
  assert.equal(root.querySelector('[data-activity-label]')!.textContent, 'Running <script>private</script>');
  assert.equal(doc.getElementById('status')!.textContent, 'Authentication error requiring attention');
  renderActivity(root, { state: 'connected', text: 'Connected', busy: false });
  assert.equal((root.querySelector('[data-activity-spinner]') as HTMLElement).hidden, true);
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.match(css, /#activity \{ flex-shrink: 0;/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /#status \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/);
});

test('bundled shell fences activity, preserves notices and keeps projection read-only', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const built = await build({ entryPoints: [new URL('../src/main.ts', import.meta.url).pathname], bundle: true, write: false, format: 'iife', loader: { '.css': 'empty' } });
  const dom = new JSDOM(html, { url: 'https://gateway.example.com/dsh/?runtime=r&session=s', runScripts: 'outside-only' });
  const w = dom.window; const requests: any[] = []; let socket!: MockSocket;
  class MockSocket extends w.EventTarget {
    static OPEN = 1; readyState = 0;
    constructor() { super(); socket = this; queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new w.Event('open')); }); }
    send(raw: string) {
      const frame = JSON.parse(raw); requests.push(frame);
      if (frame.operation === 'session.attach') this.emit({ type: 'event', runtimeId: 'r', channelId: frame.payload.channelId, event: { type: 'reset', args: [] } });
      this.emit({ type: 'response', id: frame.id, ok: true, result: frame.operation === 'sessions.list' ? { sessions: [{ sessionId: 's', title: 'Fixture', running: false }] } : {} });
    }
    emit(frame: unknown) { this.dispatchEvent(new w.MessageEvent('message', { data: JSON.stringify(frame) })); }
    close() { this.readyState = 3; this.dispatchEvent(new w.Event('close')); }
  }
  Object.assign(w, { WebSocket: MockSocket, fetch: async (url: string) => ({ ok: true, status: 200, json: async () => url === './api/me' ? { csrfToken: 'csrf' } : { runtimes: [{ runtimeId: 'r', name: 'Runtime' }] } }) });
  try {
    w.eval(built.outputFiles[0].text);
    for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve));
    const channelId = requests.find(frame => frame.operation === 'session.attach').payload.channelId;
    const event = (type: string, value: unknown, channel = channelId) => socket.emit({ type: 'event', runtimeId: 'r', channelId: channel, event: { type, args: [value] } });
    const label = () => w.document.querySelector('[data-activity-label]')!.textContent;
    assert.equal(label(), 'Connected'); const before = requests.length;
    event('status', 'Keep this error until acknowledged');
    event('running', true, 'old-channel'); assert.equal(label(), 'Connected');
    event('running', true); assert.equal(label(), 'Waiting for model…');
    event('process', { type: 'tool-call', turn: 1, callId: 'a', name: '<unsafe>', detail: 'must not show' });
    assert.equal(label(), 'Running <unsafe>'); assert.equal(w.document.querySelector('unsafe'), null);
    event('running', false); assert.equal(label(), 'Connected');
    assert.equal(w.document.getElementById('status')!.textContent, 'Keep this error until acknowledged');
    assert.equal(requests.length, before);
    event('status', 'A second actionable error');
    const noticeNode = w.document.getElementById('status')!.firstChild;
    event('status', 'A second actionable error');
    assert.equal(w.document.getElementById('status')!.firstChild, noticeNode, 'duplicate notices do not reannounce an unchanged live region');
    assert.match(w.document.getElementById('status')!.textContent!, /Keep this error until acknowledged/);
    assert.equal(w.document.getElementById('status')!.textContent!.split('A second actionable error').length, 2);
    socket.emit({ type: 'runtimes', runtimes: [] });
    assert.match(w.document.getElementById('status')!.textContent!, /Keep this error until acknowledged/);
    assert.match(w.document.getElementById('status')!.textContent!, /Selected runtime disconnected/);
    socket.close();
    assert.equal(w.document.getElementById('activity')!.dataset.state, 'reconnecting');
    assert.match(w.document.getElementById('status')!.textContent!, /Keep this error until acknowledged/);
    assert.match(w.document.getElementById('status')!.textContent!, /A second actionable error/);
    w.document.getElementById('dismiss-status')!.click(); assert.equal(w.document.getElementById('status')!.hidden, true);
  } finally {
    for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve));
    w.close();
  }
});
