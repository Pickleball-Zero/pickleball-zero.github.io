// App-shell cache for the multi-phone version, so the page can open with no signal.
// - One cache per app version (sw.js?v=<build>); older caches are deleted when this version activates.
// - Same-origin GET requests inside /live/ only. Database calls go to another origin and are never touched; the URL
//   hash (where session links keep their keys) is never sent to the server, so it never reaches the cache.
// - Network first: with a connection every file comes fresh, so updates are never held back. ../version.json is outside
//   /live/ and always goes to the network, so the update check keeps working.
const V = new URL(self.location.href).searchParams.get('v') || '0';
const CACHE = 'pz-live-shell-' + V;
const SCOPE = new URL('./', self.registration.scope).pathname;
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('pz-live-shell') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  const key = req.mode === 'navigate' ? new Request(url.pathname) : req;
  e.respondWith(fetch(req).then(res => {
    if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(key, copy)).catch(() => { }); }
    return res;
  }).catch(async () => {
    const c = await caches.open(CACHE);
    return (await c.match(key)) || (req.mode === 'navigate' ? await c.match(new Request(SCOPE)) : undefined) || Response.error();
  }));
});
