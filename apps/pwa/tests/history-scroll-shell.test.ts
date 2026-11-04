import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

test('shell auto-load is read-only and old channel events and acknowledgments are ignored', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const built = await build({ entryPoints: [new URL('../src/main.ts', import.meta.url).pathname], bundle: true, write: false, format: 'iife', loader: { '.css': 'empty' } });
  const dom = new JSDOM(html, { url: 'https://gateway.example.com/dsh/?runtime=r&session=s', runScripts: 'outside-only' });
  const w = dom.window, requests: any[] = []; let socket: MockSocket;
  class MockSocket extends w.EventTarget {
    static OPEN = 1; readyState = 0;
    constructor() { super(); socket = this; queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new w.Event('open')); }); }
    emit(frame: unknown) { this.dispatchEvent(new w.MessageEvent('message', { data: JSON.stringify(frame) })); }
    event(channel: string, type: string, args: unknown[] = []) { this.emit({ type: 'event', runtimeId: 'r', channelId: channel, event: { type, args } }); }
    send(raw: string) {
      const frame = JSON.parse(raw); requests.push(frame);
      if (frame.operation === 'session.history') return;
      if (frame.operation === 'session.attach') {
        this.event(frame.payload.channelId, 'reset'); this.event(frame.payload.channelId, 'history', ['assistant', `Transcript ${frame.payload.sessionId}`]); this.event(frame.payload.channelId, 'historyState', [true]);
      }
      this.emit({ type: 'response', id: frame.id, ok: true, result: frame.operation === 'sessions.list' ? { sessions: [{ sessionId: 's', title: 'One' }, { sessionId: 't', title: 'Two' }] } : {} });
    }
    close() { this.readyState = 3; this.dispatchEvent(new w.Event('close')); }
  }
  Object.assign(w, { WebSocket: MockSocket, fetch: async (url: string) => ({ ok: true, json: async () => url === './api/me' ? { csrfToken: 'csrf' } : { runtimes: [{ runtimeId: 'r', name: 'Runtime' }] } }) });
  w.eval(built.outputFiles[0].text); await flush();
  const root = w.document.getElementById('chat')!;
  assert.equal(w.document.getElementById('history'), null); assert.equal(w.document.getElementById('latest'), null);
  assert.match(root.textContent!, /Transcript s/); assert.equal(requests.filter(x => x.operation === 'session.history').length, 0);
  const up = () => root.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -10, bubbles: true }));
  up(); up(); await flush();
  const first = requests.find(x => x.operation === 'session.history'); assert.ok(first);
  assert.equal(requests.filter(x => x.operation === 'session.history').length, 1);
  // An unrelated sidebar refresh must not invalidate the history read's owner.
  (w.document.getElementById('refresh') as HTMLButtonElement).click(); await flush();
  socket!.event(first.payload.channelId, 'historyState', [true]); socket!.emit({ type: 'response', id: first.id, ok: true, result: {} }); await flush();
  up(); await flush(); assert.equal(requests.filter(x => x.operation === 'session.history').length, 2);
  const second = requests.filter(x => x.operation === 'session.history')[1];
  const session = w.document.getElementById('session') as HTMLSelectElement; session.value = 't'; session.dispatchEvent(new w.Event('change')); await flush();
  assert.match(root.textContent!, /Transcript t/);
  socket!.event(second.payload.channelId, 'historyPrependStart'); socket!.event(second.payload.channelId, 'history', ['assistant', 'STALE OLD HISTORY']); socket!.event(second.payload.channelId, 'historyState', [false]); socket!.event(second.payload.channelId, 'historyPrependEnd');
  socket!.emit({ type: 'response', id: second.id, ok: true, result: {} }); await flush();
  assert.doesNotMatch(root.textContent!, /STALE/); assert.match(root.textContent!, /Transcript t/);
  up(); await flush(); assert.equal(requests.filter(x => x.operation === 'session.history').length, 3);
  assert.equal(requests.filter(x => /session\.(send|stop|approval|model\.select)/.test(x.operation)).length, 0);
  dom.window.close();
});
