/* Open Compass service worker */
const VERSION = 'v15';
const CACHE = `open-compass-${VERSION}`;
// The opening_hours bundle (~360 KB, ~73 KB gzipped; see scripts/build_vendor.mjs) lives in
// its own cache that survives app-version bumps, so a new release doesn't re-download it.
// Bump this only when vendor/ changes.
const VENDOR_CACHE = 'open-compass-vendor-2';
const VENDOR = ['./vendor/opening_hours.mjs'];
// Repeat launches on a slow/flaky network: serve the cached copy if the network hasn't
// answered within this time (the network response still refreshes the cache).
const SHELL_TIMEOUT_MS = 2500;
const TILE_TIMEOUT_MS = 4000;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './geo.js',
  './compass.js',
  './data.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './themes/registry.js',
  './themes/picker.js',
  // Looks (themes/registry.js): small CSS files, precached so switching works offline.
  './themes/c04.css',
  './themes/c05.css',
  './themes/c06.css',
  './themes/m02.css',
  './themes/m04.css',
  './themes/m05.css',
  './themes/m06.css',
  './themes/m07.css',
  './themes/m08.css',
  './themes/m09.css',
  './themes/m11.css',
  './themes/m12.css',
  './themes/c01.css',
  './themes/c07.css',
  './themes/brass.css',
  './themes/mono.css',
  './themes/type.css',
];

const scopeUrl = (path) => new URL(path, self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const [cache, vendor] = await Promise.all([caches.open(CACHE), caches.open(VENDOR_CACHE)]);
    // Add individually so one missing file doesn't fail the whole install.
    // 'no-cache' revalidates with the server (always fresh, like 'reload') but lets a file the
    // page has just downloaded come back as a 304 instead of being downloaded a second time.
    const add = (c, p) => c.add(new Request(scopeUrl(p), { cache: 'no-cache' })).catch((err) => {
      console.warn('[sw] precache failed for', p, err);
    });
    await Promise.all([
      ...SHELL.map((p) => add(cache, p)),
      ...VENDOR.map(async (p) => { if (!(await vendor.match(scopeUrl(p)))) await add(vendor, p); }),
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith('open-compass-') && k !== CACHE && k !== VENDOR_CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const CACHE_FIRST = new Set(VENDOR.map(scopeUrl));
// Daily data tiles (tiles/meta.json, tiles/<key>.json, tiles/<mode>/<key>.json): never precached; always
// network-first so a new day's data shows up, with the cached copy as offline fallback.
const TILES_PREFIX = new URL(scopeUrl('./tiles/')).pathname;
const isTile = (url) => url.pathname.startsWith(TILES_PREFIX) && url.pathname.endsWith('.json');

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Overpass etc.

  if (req.mode !== 'navigate' && CACHE_FIRST.has(url.origin + url.pathname)) {
    event.respondWith(cacheFirst(req));
  } else {
    networkFirst(event, isTile(url) ? TILE_TIMEOUT_MS : SHELL_TIMEOUT_MS);
  }
});

function cacheable(res) {
  return res && res.ok && res.type === 'basic';
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Network-first: always try fresh (revalidating HTTP cache); fall back to the cache when
// offline or when the network is slower than `timeoutMs` and a cached copy exists.
function networkFirst(event, timeoutMs) {
  const req = event.request;
  const isNav = req.mode === 'navigate';
  const key = isNav ? scopeUrl('./index.html') : req;
  const net = (async () => {
    // Navigation requests can't be re-created with a different cache mode, so fetch by URL.
    const res = await fetch(isNav ? req.url : req, { cache: 'no-cache' });
    if (cacheable(res)) {
      const cache = await caches.open(CACHE);
      await cache.put(key, res.clone()).catch(() => {});
    }
    return res;
  })();
  event.waitUntil(net.catch(() => {})); // let the cache update finish after we've responded
  const fromCache = async () => {
    const cache = await caches.open(CACHE);
    return isNav
      ? (await cache.match(req)) || (await cache.match(key)) || (await cache.match(scopeUrl('./')))
      : cache.match(req);
  };
  event.respondWith((async () => {
    try {
      return await Promise.race([net, delay(timeoutMs).then(async () => (await fromCache()) || net)]);
    } catch (err) {
      const cached = await fromCache();
      if (cached) return cached;
      throw err;
    }
  })());
}

// Cache-first for large, rarely-changing vendor files.
async function cacheFirst(req) {
  const cache = await caches.open(VENDOR_CACHE);
  const cached = await cache.match(req, { ignoreSearch: true });
  if (cached) return cached;
  const res = await fetch(req);
  if (cacheable(res)) cache.put(req, res.clone()).catch(() => {});
  return res;
}
