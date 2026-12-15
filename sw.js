/* Open Compass service worker */
const VERSION = 'v18';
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
const META_TIMEOUT_MS = 2000;
// Daily data tiles live in their own cache that survives app-version bumps. Each tile is stored
// under its URL plus the meta.json `generated` stamp it belongs to (?oc-gen=...), so while
// meta.json still names that generation a tile is served straight from the cache with no
// request at all; a new build's meta.json makes every tile miss once and revalidate.
const TILE_CACHE = 'open-compass-tiles-1';
const TILE_CACHE_MAX = 300; // tile entries (all-mode + per-mode); oldest-written are evicted first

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
];

// Looks (themes/registry.js) are not precached: a visitor uses one, so each is cached on first use
// by the network-first handler below. On install, any look the page has already loaded (it is
// in the HTTP cache, e.g. the saved look on the very first visit or the look in use before an
// update) is added too, so the active look stays available offline.
const THEMES = ['c04', 'c05', 'c06', 'm02', 'm04', 'm05', 'm06', 'm07', 'm08', 'm09', 'm11', 'm12',
  'c01', 'c07', 'brass', 'mono', 'type'].map((id) => `./themes/${id}.css`);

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
      ...THEMES.map((p) => fetch(scopeUrl(p), { cache: 'only-if-cached', mode: 'same-origin' })
        .then((res) => (res.ok ? add(cache, p) : null), () => null)),
    ]);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith('open-compass-') && k !== CACHE && k !== VENDOR_CACHE && k !== TILE_CACHE)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const CACHE_FIRST = new Set(VENDOR.map(scopeUrl));
// Daily data tiles (tiles/meta.json, tiles/<key>.json, tiles/<mode>/<key>.json): never precached.
// meta.json is always network-first so a new build shows up; tiles are network-first only when
// the cache has no copy for the current generation. The cached copy is the offline fallback.
const TILES_PREFIX = new URL(scopeUrl('./tiles/')).pathname;
const META_URL = scopeUrl('./tiles/meta.json');
const META_PATH = new URL(META_URL).pathname;
const isTile = (url) => url.pathname.startsWith(TILES_PREFIX) && url.pathname.endsWith('.json');

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch Overpass etc.

  if (req.mode !== 'navigate' && CACHE_FIRST.has(url.origin + url.pathname)) {
    event.respondWith(cacheFirst(req));
  } else {
    if (url.pathname === META_PATH) networkFirst(event, META_TIMEOUT_MS, { cacheName: TILE_CACHE, onResponse: setGeneration });
    else if (isTile(url)) tileFetch(event);
    else networkFirst(event, SHELL_TIMEOUT_MS);
  }
});

function cacheable(res) {
  return res && res.ok && res.type === 'basic';
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Network-first: always try fresh (revalidating HTTP cache); fall back to the cache when
// offline or when the network is slower than `timeoutMs` and a cached copy exists.
// opts: cacheName; storeKey (store under this URL instead of the request's, replacing any
// other ?search variant of it); onResponse (sees each cacheable network response first).
function networkFirst(event, timeoutMs, opts) {
  event.respondWith(networkFirstResponse(event, timeoutMs, opts));
}

async function networkFirstResponse(event, timeoutMs, { cacheName = CACHE, storeKey = null, onResponse = null } = {}) {
  const req = event.request;
  const isNav = req.mode === 'navigate';
  const key = storeKey || (isNav ? scopeUrl('./index.html') : req);
  const net = (async () => {
    // Navigation requests can't be re-created with a different cache mode, so fetch by URL.
    const res = await fetch(isNav ? req.url : req, { cache: 'no-cache' });
    if (cacheable(res)) {
      if (onResponse) onResponse(res);
      const cache = await caches.open(cacheName);
      if (storeKey) await cache.delete(req.url, { ignoreSearch: true }).catch(() => {}); // older generations
      await cache.put(key, res.clone()).catch(() => {});
      if (storeKey) event.waitUntil(trimTiles());
    }
    return res;
  })();
  event.waitUntil(net.catch(() => {})); // let the cache update finish after we've responded
  const fromCache = async () => {
    const cache = await caches.open(cacheName);
    return isNav
      ? (await cache.match(req)) || (await cache.match(key)) || (await cache.match(scopeUrl('./')))
      : cache.match(req, { ignoreSearch: !!storeKey });
  };
  try {
    return await Promise.race([net, delay(timeoutMs).then(async () => (await fromCache()) || net)]);
  } catch (err) {
    const cached = await fromCache();
    if (cached) return cached;
    throw err;
  }
}

// ---- tiles keyed by meta.json generation
let generation = null; // Promise<string|null>: `generated` of the newest meta.json seen

const generatedOf = (m) => (m && typeof m.generated === 'string' && m.generated) || null;

function setGeneration(res) {
  generation = res.clone().json().then(generatedOf, () => null);
}

function currentGeneration() {
  // After a worker restart: the meta.json last stored is the newest one seen.
  if (!generation) {
    generation = caches.open(TILE_CACHE)
      .then((c) => c.match(META_URL))
      .then((res) => (res ? res.json() : null))
      .then(generatedOf, () => null);
  }
  return generation;
}

function tileFetch(event) {
  event.respondWith((async () => {
    const gen = await currentGeneration();
    // No meta.json seen yet (or one without `generated`): plain network-first.
    let storeKey = null;
    if (gen) {
      const u = new URL(event.request.url);
      u.searchParams.set('oc-gen', gen);
      storeKey = u.href;
      const hit = await caches.open(TILE_CACHE).then((c) => c.match(storeKey)).catch(() => null);
      if (hit) return hit;
    } else {
      storeKey = event.request.url; // still one entry per path in the tile cache
    }
    return networkFirstResponse(event, TILE_TIMEOUT_MS, { cacheName: TILE_CACHE, storeKey });
  })());
}

// Keep the tile cache bounded: Cache.keys() lists entries in insertion order, and a tile is
// re-inserted whenever it's refreshed for a new generation, so the first ones are the least recent.
let trimming = null;
function trimTiles() {
  if (!trimming) {
    trimming = (async () => {
      const cache = await caches.open(TILE_CACHE);
      const keys = (await cache.keys()).filter((r) => new URL(r.url).pathname !== META_PATH);
      const extra = keys.length - TILE_CACHE_MAX;
      for (let i = 0; i < extra; i++) await cache.delete(keys[i]);
    })().catch(() => {}).finally(() => { trimming = null; });
  }
  return trimming;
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
