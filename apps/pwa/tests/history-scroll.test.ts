import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { HistoryScrollCoordinator } from '../src/history-scroll';
import { ScrollController } from '../../../ui/chat/src/streaming';

const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
function setup() {
  const dom = new JSDOM('<main id="chat"></main><button></button><textarea></textarea>');
  const root = dom.window.document.querySelector('main')!, button = dom.window.document.querySelector('button')!;
  let height = 1500, requests = 0, errors = 0, latest = 0;
  Object.defineProperties(root, { scrollHeight: { get: () => height }, clientHeight: { get: () => 500 } });
  const scroll = new ScrollController(root);
  let resolve!: () => void, reject!: () => void;
  const coordinator = new HistoryScrollCoordinator(root, button, {
    scroll, scrollToLatest: () => { latest++; scroll.mode = 'follow'; scroll.onLayoutChanged(); },
    requestHistory: () => { requests++; return new Promise<void>((yes, no) => { resolve = yes; reject = no; }); },
    onError: () => { errors++; },
  });
  coordinator.connection(true); coordinator.historyState(true);
  const up = () => root.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaY: -1, bubbles: true }));
  const event = (type: string) => { coordinator.beforeEvent({ type }); coordinator.afterEvent({ type }); };
  return { dom, root, button, scroll, coordinator, up, event, resolve: () => resolve(), resolver: () => resolve, reject: () => reject(), height: (n: number) => { height = n; }, requests: () => requests, errors: () => errors, latest: () => latest };
}

test('loads once for upward intent, gates distance and never loads on layout', async () => {
  const s = setup(); s.coordinator.layout(); await tick(); assert.equal(s.requests(), 0);
  s.root.scrollTop = 700; s.root.dispatchEvent(new s.dom.window.Event('scroll')); s.up(); await tick(); assert.equal(s.requests(), 0);
  s.root.scrollTop = 480; s.root.dispatchEvent(new s.dom.window.Event('scroll')); await tick(); assert.equal(s.requests(), 1);
  s.up(); s.coordinator.layout(); await tick(); assert.equal(s.requests(), 1);
  s.coordinator.dispose(); s.scroll.dispose();
});

for (const ackFirst of [true, false]) test(`single flight waits for ack and prepend end (${ackFirst})`, async () => {
  const s = setup(); s.up(); await tick(); s.event('historyPrependStart');
  s.coordinator.historyState(true);
  if (ackFirst) { s.resolve(); await tick(); }
  s.up(); await tick(); assert.equal(s.requests(), 1);
  s.event('historyPrependEnd');
  if (!ackFirst) { s.up(); await tick(); assert.equal(s.requests(), 1); s.resolve(); await tick(); }
  await tick(); assert.equal(s.requests(), 1);
  s.up(); await tick(); assert.equal(s.requests(), 2);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('empty page settles with history state; exhausted history stays idle', async () => {
  const s = setup(); s.up(); await tick(); s.resolve(); await tick(); s.up(); await tick(); assert.equal(s.requests(), 1);
  s.coordinator.historyState(false); s.up(); await tick(); assert.equal(s.requests(), 1);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('reset ignores late acknowledgment and reconnect requires fresh history state', async () => {
  const s = setup(); s.up(); await tick(); const settleOld = s.resolver();
  s.coordinator.connection(false); s.coordinator.connection(true); s.up(); await tick(); assert.equal(s.requests(), 1);
  s.coordinator.historyState(true); s.up(); await tick(); assert.equal(s.requests(), 2);
  settleOld(); await tick(); s.coordinator.historyState(true); s.up(); await tick(); assert.equal(s.requests(), 2);
  s.resolve(); await tick(); s.up(); await tick(); assert.equal(s.requests(), 3);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('error retries only on a new gesture; unrelated inputs cannot request history', async () => {
  const s = setup(); s.dom.window.document.querySelector('textarea')!.dispatchEvent(new s.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await tick(); assert.equal(s.requests(), 0);
  s.up(); await tick(); s.reject(); await tick(); assert.equal(s.errors(), 1);
  s.coordinator.layout(); s.root.dispatchEvent(new s.dom.window.Event('scroll')); await tick(); assert.equal(s.requests(), 1);
  s.up(); await tick(); assert.equal(s.requests(), 2);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('overlay uses actual gap on layout/resize and latest resumes existing follow mode', async () => {
  const s = setup(); assert.equal(s.button.hidden, false);
  s.scroll.mode = 'sticky'; s.button.click(); assert.equal(s.latest(), 1); assert.equal(s.scroll.mode, 'follow'); assert.equal(s.root.scrollTop, 1000); assert.equal(s.button.hidden, true);
  s.height(1600); s.dom.window.dispatchEvent(new s.dom.window.Event('resize')); assert.equal(s.button.hidden, false);
  s.root.scrollTop = 1052; s.coordinator.layout(); assert.equal(s.button.hidden, true);
  await tick(); assert.equal(s.requests(), 0);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('only pointer-backed upward scrollbar scrolling changes the existing mode', async () => {
  const s = setup(); s.root.scrollTop = 600; s.root.dispatchEvent(new s.dom.window.Event('scroll'));
  s.root.scrollTop = 400; s.root.dispatchEvent(new s.dom.window.Event('scroll')); await tick();
  assert.equal(s.scroll.mode, 'follow'); assert.equal(s.requests(), 0);
  s.root.dispatchEvent(new s.dom.window.MouseEvent('pointerdown', { button: 0, bubbles: true }));
  s.root.scrollTop = 300; s.root.dispatchEvent(new s.dom.window.Event('scroll')); await tick();
  assert.equal(s.scroll.mode, 'sticky'); assert.equal(s.requests(), 1);
  s.root.scrollTop = 1000; s.root.dispatchEvent(new s.dom.window.Event('scroll')); assert.equal(s.scroll.mode, 'follow');
  s.coordinator.dispose(); s.scroll.dispose();
});

test('root keyboard and downward touch drag load but nested editable gestures do not', async () => {
  const s = setup(); const editable = s.dom.window.document.createElement('textarea'); s.root.append(editable);
  editable.dispatchEvent(new s.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true })); await tick(); assert.equal(s.requests(), 0);
  s.root.dispatchEvent(new s.dom.window.KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })); await tick(); assert.equal(s.requests(), 1);
  s.coordinator.reset(); s.scroll.reset(); s.coordinator.historyState(true);
  const touch = (type: string, y: number) => { const event = new s.dom.window.Event(type, { bubbles: true }); Object.defineProperty(event, 'touches', { value: [{ clientY: y }] }); s.root.dispatchEvent(event); };
  touch('touchstart', 10); touch('touchmove', 30); await tick(); assert.equal(s.requests(), 2);
  s.coordinator.dispose(); s.scroll.dispose();
});

test('short viewport upward gesture loads without a scroll event; coordinator leaves anchors alone', async () => {
  const s = setup(); s.height(100); let anchors = 0;
  s.scroll.beginPrepend = () => { anchors++; }; s.scroll.endPrepend = () => { anchors++; };
  s.up(); await tick(); assert.equal(s.requests(), 1);
  s.event('historyPrependStart'); s.event('historyPrependEnd'); assert.equal(anchors, 0);
  s.coordinator.dispose(); s.scroll.dispose();
});
