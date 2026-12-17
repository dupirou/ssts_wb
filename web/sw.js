/* Offline support for stadium Wi-Fi and the subway: the schedule keeps opening without a network.
   Network first for everything, so nothing goes stale while online; the cache answers only when the
   network fails or takes longer than 4 s. The build stamps VERSION, which retires the old cache. */
const VERSION = '__BUILD_VERSION__';
const CACHE = 'ssts-' + VERSION;
const SHELL = [
  './',
  './site.js',
  './round-detail.js',
  './site.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './data/calendar.json',
  './data/updates.json'
];
const SLOW_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith('ssts-') && k !== CACHE).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Athlete documents contain their own results. Keep one copy per athlete,
// independent of filters, and reuse it when comparing two skaters.
const home = () => new URL('./', self.registration.scope).href;
function cacheKey(request) {
  const url = new URL(request.url);
  const athlete = url.pathname.match(/^\/athletes\/(ath-[a-f0-9]{20}|wu-dajing)\/?$/);
  if (athlete) return new URL('/athletes/' + athlete[1] + '/', url).href;
  if (request.mode === 'navigate') return home();
  return url.search ? null : request;
}

async function networkFirst(request) {
  const key = cacheKey(request);
  if (!key) return fetch(request);
  const cache = await caches.open(CACHE).catch(() => null);
  if (!cache) return fetch(request);
  const shellAsset = /\.(?:js|css)$/.test(new URL(request.url).pathname);
  const network = fetch(request, shellAsset ? { cache: 'no-cache' } : {}).then((response) => {
    if (response.ok && response.type === 'basic') cache.put(key, response.clone()).catch(() => {});
    return response;
  });
  network.catch(() => {}); // a late failure after the cache already answered is expected offline
  const slow = new Promise((resolve) => setTimeout(resolve, SLOW_MS, null));
  const first = await Promise.race([network.catch(() => null), slow]);
  if (first && first.status < 500) return first;
  const saved = await cache.match(key);
  if (saved) return saved;
  try {
    // Do not replace a slow first visit with another skater's cached shell.
    return await network;
  } catch (error) {
    if (request.mode === 'navigate' && key !== home()) {
      const shell = await cache.match(home());
      if (shell) return shell;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(networkFirst(request));
});
