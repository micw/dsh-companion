/* Static shell only. Never intercept APIs, websocket, commands or arbitrary paths. */
const PREFIX = `dsh-companion-shell:${self.registration.scope}:`;
const CACHE = PREFIX + '__SHELL_VERSION__';
const BASE = self.registration.scope;
const SHELL = ['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'].map(name => new URL(name, BASE).href);
const OPTIONAL = new Set(['mermaid.js', 'math.js'].map(name => new URL(name, BASE).href));
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL))); });
self.addEventListener('message', event => {
  if (event.data?.type !== 'ACTIVATE_UPDATE') return;
  // Only a same-origin window in this deployment may explicitly activate a waiting worker.
  const source = event.source;
  if (!source?.url || !source.url.startsWith(BASE)) return;
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.search || url.origin !== new URL(BASE).origin) return;
  const target = url.href === BASE ? new URL('index.html', BASE).href : url.href;
  if (!SHELL.includes(target) && !OPTIONAL.has(target)) return;
  event.respondWith(fetch(event.request).then(async response => {
    if (OPTIONAL.has(target) && response.ok) await (await caches.open(CACHE)).put(target, response.clone());
    return response;
  }).catch(async () => {
    const response = await (await caches.open(CACHE)).match(target);
    return response || Response.error();
  }));
});
