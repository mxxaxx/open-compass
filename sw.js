/* Open Compass service worker */
const VERSION = 'v5';
const CACHE = `open-compass-${VERSION}`;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './geo.js',
  './compass.js',
  './data.js',
  './vendor/opening_hours.mjs',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

const scopeUrl = (path) => new URL(path, self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Add individually so one missing file doesn't fail the whole install.
    await Promise.all(SHELL.map((p) =>
      cache.add(new Request(scopeUrl(p), { cache: 'reload' })).catch((err) => {
        console.warn('[sw] precache failed for', p, err);
      })
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith('open-compass-') && k !== CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const CACHE_FIRST = new Set([scopeUrl('./vendor/opening_hours.mjs')]);
// Daily data tiles (tiles/meta.json, tiles/<key>.json): never precached; always
// network-first so a new day's data shows up, with the cached copy as offline fallback.
const TILES_PREFIX = new URL(scopeUrl('./tiles/')).pathname;
const isTile = (url) => url.pathname.startsWith(TILES_PREFIX) && url.pathname.endsWith('.json');

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Overpass etc.

  if (isTile(url)) {
    event.respondWith(networkFirst(req));
  } else if (req.mode !== 'navigate' && CACHE_FIRST.has(url.origin + url.pathname)) {
    event.respondWith(cacheFirst(req));
  } else {
    event.respondWith(networkFirst(req));
  }
});

function cacheable(res) {
  return res && res.ok && res.type === 'basic';
}

// Network-first: always try fresh (revalidating HTTP cache), fall back to cache offline.
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const isNav = req.mode === 'navigate';
  try {
    // Navigation requests can't be re-created with a different cache mode, so fetch by URL.
    const res = await fetch(isNav ? req.url : req, { cache: 'no-cache' });
    if (cacheable(res)) {
      const key = isNav ? scopeUrl('./index.html') : req;
      cache.put(key, res.clone()).catch(() => {});
    }
    return res;
  } catch (err) {
    const cached = isNav
      ? (await cache.match(req)) ||
        (await cache.match(scopeUrl('./index.html'))) ||
        (await cache.match(scopeUrl('./')))
      : await cache.match(req);
    if (cached) return cached;
    throw err;
  }
}

// Cache-first for large, rarely-changing vendor files.
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (cacheable(res)) cache.put(req, res.clone()).catch(() => {});
  return res;
}
