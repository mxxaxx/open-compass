/* Open Compass service worker */
const VERSION = 'v1';
const CACHE = `open-compass-${VERSION}`;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './geo.js',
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Overpass, tiles, etc.

  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(req));
  } else {
    event.respondWith(staleWhileRevalidate(req, event));
  }
});

async function networkFirstNavigation(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(scopeUrl('./index.html'), res.clone()).catch(() => {});
    return res;
  } catch (err) {
    const cached = (await cache.match(scopeUrl('./index.html'))) || (await cache.match(scopeUrl('./')));
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(req, event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req, { ignoreSearch: true });
  const network = fetch(req).then((res) => {
    if (res && res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}
