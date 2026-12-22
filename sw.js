// Moteur : cache d'abord. Le reste : réseau d'abord, cache si hors ligne.
const C = 'v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(C), hit = await c.match(e.request);
    if (hit && u.pathname.includes('/engine/')) return hit;
    try { const r = await fetch(e.request); if (r.ok) await c.put(e.request, r.clone()); return r; }
    catch (x) { if (hit) return hit; throw x; }
  })());
});
