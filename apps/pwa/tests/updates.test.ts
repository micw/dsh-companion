import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { UpdateController } from '../src/updates';
import { configureDeployment } from '../src/deployment';
const loaded = '1111111111111111', newer = '2222222222222222';
class Worker extends EventTarget {
  state = 'installed'; messages: unknown[] = [];
  postMessage(message: unknown) { this.messages.push(message); }
}
class Registration extends EventTarget {
  waiting: Worker | null = new Worker(); installing: Worker | null = null;
  scope = 'https://example.test/app/'; updates = 0; unregistered = false;
  async update() { this.updates++; }
  async unregister() { this.unregistered = true; return true; }
}
function fixture() {
  const dom = new JSDOM('<button hidden>Update</button>', { url: 'https://example.test/app/', pretendToBeVisual: true });
  const sw = Object.assign(new EventTarget(), { controller: {} as unknown, getRegistrations: async () => [] as Registration[], register: async (_url: string, _options: unknown) => new Registration() });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const set = (key: string, value: unknown) => {
    if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  set('window', dom.window); set('document', dom.window.document); set('navigator', { serviceWorker: sw });
  set('fetch', async () => new Response(JSON.stringify({ version: loaded })));
  const button = dom.window.document.querySelector('button')!;
  return { dom, sw, button, set, restore() {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  } };
}
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); };

test('waiting activation requires explicit safe persistence and reloads exactly once', async () => {
  const f = fixture(), reg = new Registration(); let safe = false, reloads = 0;
  const c = new UpdateController({ updateButton: f.button, version: loaded, beforeReload: () => safe, reload: () => reloads++ });
  try {
    await c.start(reg as unknown as ServiceWorkerRegistration); assert.equal(f.button.hidden, false);
    f.sw.dispatchEvent(new Event('controllerchange')); assert.equal(reloads, 0);
    f.button.click(); await flush(); assert.equal(reg.waiting!.messages.length, 0); assert.equal(f.button.disabled, false); assert.match(f.button.title, /Finish/);
    safe = true; f.button.click(); f.button.click(); await flush();
    assert.deepEqual(reg.waiting!.messages, [{ type: 'ACTIVATE_UPDATE' }]); assert.equal(f.button.disabled, true);
    f.sw.dispatchEvent(new Event('controllerchange')); f.sw.dispatchEvent(new Event('controllerchange')); assert.equal(reloads, 1);
  } finally { c.dispose(); f.restore(); }
});
test('first install never reloads; installed updates become visible', async () => {
  const f = fixture(), reg = new Registration(); let reloads = 0; f.sw.controller = null;
  const c = new UpdateController({ updateButton: f.button, version: loaded, reload: () => reloads++ });
  try {
    await c.start(reg as unknown as ServiceWorkerRegistration); assert.equal(f.button.hidden, true);
    f.sw.dispatchEvent(new Event('controllerchange')); assert.equal(reloads, 0);
    reg.waiting = null; f.sw.controller = {}; reg.installing = new Worker(); reg.dispatchEvent(new Event('updatefound'));
    reg.waiting = reg.installing; reg.installing.dispatchEvent(new Event('statechange')); assert.equal(f.button.hidden, false); assert.equal(reloads, 0);
  } finally { c.dispose(); f.restore(); }
});
test('metadata validates versions, avoids caches, pauses hidden checks and retains offline notice', async () => {
  const f = fixture(); let calls = 0, reloads = 0, current: unknown = { version: 'invalid' };
  f.set('fetch', async (url: string, options: RequestInit) => {
    calls++; assert.equal(url, './version.json'); assert.equal(options.cache, 'no-store'); assert.equal(options.credentials, 'same-origin');
    if (current === null) throw new Error('secret'); return new Response(JSON.stringify(current));
  });
  const c = new UpdateController({ updateButton: f.button, version: loaded, reload: () => reloads++ });
  try {
    await c.start(); assert.equal(f.button.hidden, true);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true }); await c.check(); assert.equal(calls, 1);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false }); current = { version: newer };
    document.dispatchEvent(new f.dom.window.Event('visibilitychange')); await flush(); assert.equal(f.button.hidden, false);
    current = null; await c.check(); assert.equal(f.button.hidden, false); assert.doesNotMatch(f.button.title, /secret/);
    f.button.click(); await flush(); assert.equal(reloads, 1);
    c.dispose(); window.dispatchEvent(new f.dom.window.Event('online')); await flush(); assert.equal(calls, 3);
  } finally { c.dispose(); f.restore(); }
});
test('checks serialize and persistence rejection never activates', async () => {
  const f = fixture(), reg = new Registration(); let release!: () => void;
  f.set('fetch', async () => { await new Promise<void>(resolve => { release = resolve; }); return new Response(JSON.stringify({ version: loaded })); });
  const c = new UpdateController({ updateButton: f.button, version: loaded, beforeReload: async () => { throw new Error('secret'); } });
  try {
    const starting = c.start(reg as unknown as ServiceWorkerRegistration); await c.check(); assert.equal(reg.updates, 1); release(); await starting;
    f.button.click(); await flush(); assert.equal(reg.waiting!.messages.length, 0); assert.equal(f.button.disabled, false); assert.doesNotMatch(f.button.title, /secret/);
    c.dispose(); f.button.click(); await flush(); assert.equal(reg.waiting!.messages.length, 0);
  } finally { c.dispose(); f.restore(); }
});
test('deployment registers its scoped worker and checks network versions', async () => {
  const f = fixture(), reg = new Registration(); let registrations = 0;
  f.sw.register = async (url, options) => {
    registrations++; assert.equal(url, './sw.js');
    assert.deepEqual(options, { scope: './', updateViaCache: 'none' }); return reg;
  };
  f.set('fetch', async (url: string) => {
    assert.equal(url, './version.json'); return new Response(JSON.stringify({ version: newer }));
  });
  try {
    await configureDeployment({ updateButton: f.button, version: loaded });
    assert.equal(registrations, 1); assert.equal(reg.unregistered, false); assert.equal(f.button.hidden, false);
  } finally { f.restore(); }
});
test('registration disables HTTP cache and failures fall back to metadata', async () => {
  const f = fixture(); let options: unknown;
  f.sw.register = async (_url, value) => { options = value; throw new Error('secret'); };
  f.set('fetch', async (url: string) => new Response(JSON.stringify({ version: newer })));
  try {
    await configureDeployment({ updateButton: f.button, version: loaded }); assert.deepEqual(options, { scope: './', updateViaCache: 'none' }); assert.equal(f.button.hidden, false);
  } finally { f.restore(); }
});
test('activation timeout never resends or reloads and allows explicit retry', async context => {
  const f = fixture(), reg = new Registration(); let reloads = 0;
  const c = new UpdateController({ updateButton: f.button, version: loaded, reload: () => reloads++ });
  try {
    await c.start(reg as unknown as ServiceWorkerRegistration);
    context.mock.timers.enable({ apis: ['setTimeout'] });
    f.button.click(); await flush(); context.mock.timers.tick(10_000);
    assert.equal(f.button.disabled, false); assert.equal(f.button.hidden, false); assert.equal(reg.waiting!.messages.length, 1);
    f.sw.dispatchEvent(new Event('controllerchange')); assert.equal(reloads, 0);
    f.button.click(); await flush(); assert.equal(reg.waiting!.messages.length, 2);
    f.sw.dispatchEvent(new Event('controllerchange')); assert.equal(reloads, 1);
  } finally { c.dispose(); context.mock.timers.reset(); f.restore(); }
});
