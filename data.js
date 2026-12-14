// Data layer: reads OpenStreetMap data from static daily tiles (see TILES.md),
// falling back to Overpass; evaluates opening hours, returns open places sorted by distance.

import { haversine, bearing, pointInPolygon, EARTH_R } from './geo.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://maps.vk.com/osm/tools/overpass/api/interpreter',
];

export const RADII = [1500, 5000, 15000, 40000];
export const CACHE_TTL_MS = 5 * 60 * 1000;
export const DEADLINE_MS = 45000; // overall budget for one findOpenPlaces call
export const COOLDOWN_MS = 30000; // skip an endpoint this long after a 429/504
const NEXT_CHANGE_LIMIT_MS = 8 * 24 * 3600 * 1000; // a week + a day: 24/7-like rules have no change
const REQUEST_TIMEOUT_MS = 30000;
const FRIENDLY_ERROR = "Couldn't reach the map data server. Try again in a moment.";

const ALCOHOL_SHOPS = ['alcohol', 'wine', 'beverages', 'supermarket', 'convenience'];
const DRINK_SHOPS = ['alcohol', 'wine', 'beverages'];
const UK_SMALL_SHOPS = ['newsagent', 'kiosk', 'deli'];
const SPIRITS_RE = /^(yes|retail|only)$/;
const DRINK_YES_RE = /^(yes|retail)$/;

const F_BROAD = `["shop"~"^(${ALCOHOL_SHOPS.join('|')})$"]["alcohol"!="no"]`;
const F_DRINK_SHOPS = `["shop"~"^(${DRINK_SHOPS.join('|')})$"]["alcohol"!="no"]`;
const F_SPIRITS_TAGGED = '["shop"]["drink:spirits"~"^(yes|retail|only)$"]';
const F_UK_SMALL = `["shop"~"^(${UK_SMALL_SHOPS.join('|')})$"][~"^drink:(beer|wine|spirits)$"~"^(yes|retail)$"]`;

const BAR_AMENITIES = ['bar', 'pub', 'biergarten'];
const F_BARS = `["amenity"~"^(${BAR_AMENITIES.join('|')})$"]["access"!="private"]`;
const F_CLUBS = '["amenity"="nightclub"]["access"!="private"]';

// Each filter is an Overpass tag-filter string applied with `nwr` (node, way, relation).
// `filters` is the default (broad) set; see alcoholFilters() for the variants.
export const MODES = {
  alcohol: {
    id: 'alcohol',
    label: 'Liquor store',
    countries: ['NL', 'UK'],
    filters: [F_BROAD],
  },
  cannabis: {
    id: 'cannabis',
    label: 'Coffeeshop',
    countries: ['NL'],
    filters: [
      '["shop"="cannabis"]',
      '["amenity"="coffeeshop"]',
      '["cannabis"~"^(yes|retail|only)$"]',
      '["cannabis:recreational"~"^(yes|only)$"]',
    ],
  },
  bar: {
    id: 'bar',
    label: 'Bar / pub',
    countries: ['NL', 'UK'],
    filters: [F_BARS],
  },
  club: {
    id: 'club',
    label: 'Club',
    countries: ['NL', 'UK'],
    filters: [F_CLUBS],
  },
};

// ---------------------------------------------------------------- country

// Rough outline of the European Netherlands incl. Wadden islands and Zeeland, [lon, lat].
export const NL_POLY = [
  [3.36, 51.37], [3.38, 51.27], [3.80, 51.21], [3.97, 51.22], [4.24, 51.37], [4.43, 51.36],
  [4.55, 51.43], [4.77, 51.50], [5.04, 51.47], [5.10, 51.43], [5.22, 51.27], [5.48, 51.29],
  [5.63, 51.20], [5.84, 51.16], [5.74, 50.96], [5.64, 50.85], [5.70, 50.75], [6.01, 50.75],
  [6.07, 50.85], [6.08, 50.92], [5.87, 51.05], [6.08, 51.15], [6.17, 51.18], [6.07, 51.24],
  [6.22, 51.36], [6.21, 51.51], [5.95, 51.73], [6.03, 51.83], [6.40, 51.83], [6.83, 51.97],
  [6.72, 52.12], [7.07, 52.23], [7.03, 52.63], [7.08, 52.85], [7.23, 53.18], [7.20, 53.35],
  [6.9, 53.6], [6.0, 53.6], [4.6, 53.3], [4.45, 52.9], [4.4, 52.3], [4.0, 51.95], [3.4, 51.6],
];

/** Inside the (old) rough NL bounding box widened by 0.3°: "near the Netherlands". */
export function nearNL(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return lat >= 50.45 && lat <= 54.0 && lon >= 2.9 && lon <= 7.55;
}

/** Island of Ireland outside Northern Ireland (rough). */
function inRepublicOfIreland(lat, lon) {
  return lon < -5.4 && lat > 51.3 && lat < 55.4 && !(lat > 54.05 && lon >= -8.2);
}

/** Northern French coast that falls inside the UK box. */
function inFranceNearUK(lat, lon) {
  return (lon > 0 && lat < 50.7) || (lon > 1.45 && lat < 51.0);
}

/** Rough country detection: NL polygon, then a UK box minus Ireland/France. */
export function countryOf(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (nearNL(lat, lon) && pointInPolygon(lat, lon, NL_POLY)) return 'NL';
  if (lat >= 49.8 && lat <= 60.9 && lon >= -8.7 && lon <= 1.8) {
    if (inRepublicOfIreland(lat, lon) || inFranceNearUK(lat, lon)) return null;
    return 'UK';
  }
  return null;
}

/** Very rough UK constituent country (opening_hours needs it for UK public holidays). */
export function ukStateOf(lat, lon) {
  // Northern Ireland: island of Ireland part of the UK box.
  if (lon < -5.4 && lat > 54.0 && lat < 55.4) return 'Northern Ireland';
  // Scotland: north of the Solway Firth – Berwick line.
  if (lon <= -3.1 ? lat > 54.97 : lat > 54.97 + (lon + 3.1) * 0.79) return 'Scotland';
  // Wales: west of the (approximate) Welsh border.
  if (lat > 51.35 && lat < 53.45 && lon < (lat > 52.0 ? -3.0 : -2.7)) return 'Wales';
  return 'England';
}

// ---------------------------------------------------------------- query

/**
 * Query variant for a search: 'nl-spirits' (NL + spiritsOnly: specialist shops only),
 * 'uk' (adds newsagents/kiosks/delis tagged with drink:*), or 'base'.
 */
export function queryVariant(mode, country, spiritsOnly = false) {
  if (mode !== 'alcohol') return 'base';
  if (country === 'NL' && spiritsOnly) return 'nl-spirits';
  if (country === 'UK') return 'uk';
  return 'base';
}

function filtersFor(mode, radius, variant) {
  if (mode !== 'alcohol') return MODES[mode].filters;
  if (variant === 'nl-spirits' || radius >= 40000) return [F_DRINK_SHOPS, F_SPIRITS_TAGGED];
  if (variant === 'uk') return [F_BROAD, F_UK_SMALL];
  return [F_BROAD];
}

/**
 * Build Overpass QL for a mode around a point.
 * @param {{variant?: string, country?: string|null, spiritsOnly?: boolean}} [opts]
 */
export function buildQuery(mode, lat, lon, radius, opts = {}) {
  const m = MODES[mode];
  if (!m) throw new Error(`Unknown mode: ${mode}`);
  const variant = opts.variant || queryVariant(mode, opts.country ?? null, !!opts.spiritsOnly);
  const la = Number(lat).toFixed(6);
  const lo = Number(lon).toFixed(6);
  const r = Math.round(radius);
  const timeout = r >= 40000 ? 40 : 25;
  const parts = filtersFor(mode, r, variant).map((f) => `  nwr${f}(around:${r},${la},${lo});`);
  return `[out:json][timeout:${timeout}];\n(\n${parts.join('\n')}\n);\nout center tags qt;`;
}

// ---------------------------------------------------------------- fetch + cache

const cache = new Map(); // key -> { time, elements }
const cooling = new Map(); // endpoint index -> cooldown-until timestamp
let preferredEndpoint = 0;

export function clearCache() {
  cache.clear();
  clearTiles();
}

/** Forget endpoint cooldowns and preference (mainly for tests). */
export function resetEndpoints() {
  cooling.clear();
  preferredEndpoint = 0;
}

function cacheKey(mode, variant, lat, lon, radius) {
  return `${mode}|${variant}|${lat.toFixed(3)}|${lon.toFixed(3)}|${radius}`;
}

function abortError() {
  try {
    return new DOMException('Aborted', 'AbortError');
  } catch {
    const e = new Error('Aborted');
    e.name = 'AbortError';
    return e;
  }
}

async function postOverpass(url, query, signal) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      // URLSearchParams => application/x-www-form-urlencoded, a CORS-simple request.
      body: new URLSearchParams({ data: query }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const e = new Error(`HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    const json = await res.json();
    if (!json || !Array.isArray(json.elements)) throw new Error('Bad response');
    // Overpass reports runtime errors/timeouts in `remark`, possibly with partial data.
    if (typeof json.remark === 'string' && /runtime error|timed out|out of memory/i.test(json.remark)) {
      throw new Error(json.remark);
    }
    return json.elements;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
  });
}

function endpointOrder() {
  const n = OVERPASS_ENDPOINTS.length;
  const order = Array.from({ length: n }, (_, i) => (preferredEndpoint + i) % n);
  const now = Date.now();
  const ready = order.filter((i) => !(cooling.get(i) > now));
  return ready.length ? ready : order;
}

async function fetchElements(mode, variant, lat, lon, radius, signal) {
  const key = cacheKey(mode, variant, lat, lon, radius);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_TTL_MS) return hit.elements;

  const query = buildQuery(mode, lat, lon, radius, { variant });
  let lastErr;
  // Public Overpass servers are often overloaded; make a few passes with short pauses.
  for (let pass = 0; pass < 3; pass++) {
  if (pass > 0) await sleep(1500 * pass, signal);
  for (const idx of endpointOrder()) {
    if (signal?.aborted) throw abortError();
    try {
      const elements = await postOverpass(OVERPASS_ENDPOINTS[idx], query, signal);
      preferredEndpoint = idx;
      cooling.delete(idx);
      cache.set(key, { time: Date.now(), elements });
      if (cache.size > 40) cache.delete(cache.keys().next().value);
      return elements;
    } catch (err) {
      if (signal?.aborted) throw abortError();
      if (err && (err.status === 429 || err.status === 502 || err.status === 503)) cooling.set(idx, Date.now() + COOLDOWN_MS);
      lastErr = err;
    }
  }
  }
  const e = new Error(FRIENDLY_ERROR);
  e.cause = lastErr;
  throw e;
}

// ---------------------------------------------------------------- static tiles

export const TILES_META_URL = new URL('./tiles/meta.json', import.meta.url).href;
const META_FAIL_TTL_MS = 60 * 1000; // don't re-request a missing/broken meta.json on every radius step
const TILE_TIMEOUT_MS = 20000;

const TAG_EQ = (v) => (x) => x === v;
const TAG_RE = (re) => (x) => x !== undefined && re.test(x);

/**
 * JS mirror of the Overpass tag filters for (mode, variant) — what buildQuery selects
 * (radius < 40 km). Tiles hold everything, so the 40 km step uses the same filter
 * instead of Overpass's narrower 40 km query.
 */
export function matchesQuery(tags, mode, variant = 'base') {
  const t = tags || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(t, k);
  const broad = (shops) => has('shop') && shops.includes(t.shop) && t.alcohol !== 'no';
  if (mode === 'cannabis') {
    return (
      TAG_EQ('cannabis')(t.shop) ||
      TAG_EQ('coffeeshop')(t.amenity) ||
      TAG_RE(SPIRITS_RE)(t.cannabis) ||
      TAG_RE(/^(yes|only)$/)(t['cannabis:recreational'])
    );
  }
  if (mode === 'bar' || mode === 'club') return isVenue(t, mode);
  if (mode !== 'alcohol') return false;
  if (variant === 'nl-spirits') {
    return broad(DRINK_SHOPS) || (has('shop') && TAG_RE(SPIRITS_RE)(t['drink:spirits']));
  }
  if (broad(ALCOHOL_SHOPS)) return true;
  if (variant === 'uk') {
    return (
      has('shop') && UK_SMALL_SHOPS.includes(t.shop) &&
      ['beer', 'wine', 'spirits'].some((d) => TAG_RE(DRINK_YES_RE)(t[`drink:${d}`]))
    );
  }
  return false;
}

let metaMemo = null; // { time, ttl, promise }
const tileMemo = new Map(); // `${generated}|${key}` -> Promise<elements[]>
let tileGeneration = null;

function clearTiles() {
  metaMemo = null;
  tileMemo.clear();
  tileGeneration = null;
}

class TileError extends Error {}

/** Wait for a shared promise, but reject early if this caller's signal aborts. */
function withSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** GET + parse JSON with its own timeout (shared by callers, so not tied to one signal). */
async function getJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TILE_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal });
    } catch (err) {
      throw new TileError(`fetch failed: ${url}`, { cause: err });
    }
    if (!res || !res.ok) throw new TileError(`HTTP ${res && res.status}: ${url}`);
    try {
      return await res.json();
    } catch (err) {
      throw new TileError(`bad JSON: ${url}`, { cause: err });
    }
  } finally {
    clearTimeout(timer);
  }
}

function loadMeta() {
  const now = Date.now();
  if (metaMemo && now - metaMemo.time < metaMemo.ttl) return metaMemo.promise;
  const memo = { time: now, ttl: CACHE_TTL_MS, promise: null };
  memo.promise = getJson(TILES_META_URL).then((m) => {
    const size = m && m.tileSize;
    if (!m || m.version !== 1 || !Array.isArray(m.tiles) || !(typeof size === 'number' && size > 0)) {
      throw new TileError('bad meta.json');
    }
    const meta = { generated: typeof m.generated === 'string' ? m.generated : null, tileSize: size, tiles: new Set(m.tiles.map(String)) };
    if (tileGeneration !== meta.generated) {
      tileMemo.clear();
      tileGeneration = meta.generated;
    }
    return meta;
  });
  memo.promise.catch(() => { memo.ttl = META_FAIL_TTL_MS; });
  metaMemo = memo;
  return memo.promise;
}

function loadTile(meta, key) {
  const id = `${meta.generated}|${key}`;
  let p = tileMemo.get(id);
  if (!p) {
    p = getJson(new URL(`./tiles/${key}.json`, import.meta.url).href).then((j) => {
      if (!j || !Array.isArray(j.elements)) throw new TileError(`bad tile ${key}`);
      return j.elements;
    });
    tileMemo.set(id, p);
    p.catch(() => { if (tileMemo.get(id) === p) tileMemo.delete(id); });
  }
  return p;
}

/** Tile keys (listed in meta) whose cells intersect the bbox of a circle of `radius` m. */
export function tileKeysFor(lat, lon, radius, tileSize = 0.25, listed = null) {
  const dLat = radius / 111320;
  const maxAbsLat = Math.min(89.9, Math.abs(lat) + dLat);
  const dLon = Math.min(180, radius / (111320 * Math.cos((maxAbsLat * Math.PI) / 180)));
  const y0 = Math.floor((lat - dLat) / tileSize);
  const y1 = Math.floor((lat + dLat) / tileSize);
  const x0 = Math.floor((lon - dLon) / tileSize);
  const x1 = Math.floor((lon + dLon) / tileSize);
  const keys = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const k = `${y}_${x}`;
      if (!listed || listed.has(k)) keys.push(k);
    }
  }
  return keys;
}

// Per loaded tile (its elements array), per `${mode}|${variant}`: the matching elements
// with their coordinates, as flat parallel arrays. Radius expansion and repeat searches
// re-scan the same tiles; this does the tag matching and coordinate lookup once per tile.
const tileMatches = new WeakMap(); // elements[] -> Map(filter key -> { els, lat: Float64Array, lon: Float64Array })

function matchingInTile(elements, mode, variant) {
  let byFilter = tileMatches.get(elements);
  if (!byFilter) tileMatches.set(elements, (byFilter = new Map()));
  const fk = `${mode}|${variant}`;
  let m = byFilter.get(fk);
  if (!m) {
    const els = [];
    const la = [];
    const lo = [];
    for (const el of elements) {
      const c = el && coordsOf(el);
      if (!c || !matchesQuery(el.tags, mode, variant)) continue;
      els.push(el);
      la.push(c[0]);
      lo.push(c[1]);
    }
    m = { els, lat: Float64Array.from(la), lon: Float64Array.from(lo) };
    byFilter.set(fk, m);
  }
  return m;
}

async function tileElements(meta, mode, variant, lat, lon, radius, signal) {
  const keys = tileKeysFor(lat, lon, radius, meta.tileSize, meta.tiles);
  const tiles = await withSignal(Promise.all(keys.map((k) => loadTile(meta, k))), signal);
  // Cheap bbox reject before the exact haversine test. Exact spherical bounds for angular
  // radius d: |dLat| <= d, |dLon| <= asin(sin d / cos lat); padded so it is never too tight.
  const d = radius / EARTH_R;
  const sinRatio = Math.sin(d) / Math.cos((lat * Math.PI) / 180);
  const dLat = (d * 180) / Math.PI * 1.001 + 1e-9;
  const dLon = sinRatio < 0.99 ? (Math.asin(sinRatio) * 180) / Math.PI * 1.001 + 1e-9 : 360;
  const out = [];
  for (const elements of tiles) {
    const m = matchingInTile(elements, mode, variant);
    for (let i = 0; i < m.els.length; i++) {
      const plat = m.lat[i];
      const plon = m.lon[i];
      if (Math.abs(plat - lat) > dLat || Math.abs(plon - lon) > dLon) continue;
      if (haversine(lat, lon, plat, plon) > radius) continue;
      out.push(m.els[i]);
    }
  }
  return out;
}

/**
 * Warm caches for a likely search position (e.g. the last known one) while geolocation is
 * still running: loads meta.json and the tiles of the first search radius, and the
 * opening-hours library. Never throws; findOpenPlaces reuses the in-flight promises.
 */
export function prefetch(lat, lon) {
  loadHoursLib().catch(() => {});
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  loadMeta().then((meta) => {
    for (const k of tileKeysFor(lat, lon, RADII[0], meta.tileSize, meta.tiles)) loadTile(meta, k).catch(() => {});
  }, () => {});
}

// ---------------------------------------------------------------- opening hours

/** Outside NL/UK (border areas): best guess so PH rules evaluate instead of throwing. */
function borderCountryCode(lat, lon) {
  return lon < -5.4 && lat < 55.4 ? 'ie' : lat < 51.5 && lon < 6.0 ? 'be' : 'de';
}

function nominatimFor(lat, lon, country) {
  const nom = { lat: String(lat), lon: String(lon), address: {} };
  if (country === 'NL') nom.address = { country_code: 'nl', state: '' };
  else if (country === 'UK') nom.address = { country_code: 'gb', state: ukStateOf(lat, lon) };
  else {
    nom.address = { country_code: borderCountryCode(lat, lon), state: '' };
  }
  return nom;
}

// The opening_hours library is ~360 KB (~73 KB gzipped): load it lazily (in parallel with location/tiles)
// instead of blocking the first render.
let ohLib = null;
let ohLibPromise = null;
export const OPENING_HOURS_URL = new URL('./vendor/opening_hours.mjs', import.meta.url).href;

/** Load (once) the opening_hours library. Resolves when evaluateHours() is usable. */
export function loadHoursLib() {
  if (!ohLibPromise) {
    ohLibPromise = import(OPENING_HOURS_URL).then((m) => { ohLib = m.default; return ohLib; });
    ohLibPromise.catch(() => { ohLibPromise = null; }); // allow a retry (e.g. offline first launch)
  }
  return ohLibPromise;
}
export const hoursLibReady = () => !!ohLib;

// Many shops share the same opening_hours string, so parsed objects are memoised per
// (value, holiday region[, rounded position for sun-based times]). Results are memoised
// per (object, evaluation time), so radius expansion doesn't re-evaluate inner places.
const SUN_RE = /sun|dawn|dusk/i;
const OH_MEMO_MAX = 4000;
const ohMemo = new Map();   // key -> opening_hours object | null (unparseable)
let evalMemo = { t: NaN, map: new Map() };

/** Memo key for an opening_hours value at a place (exported for tests). */
export function hoursKey(value, lat, lon, country = countryOf(lat, lon), sun = SUN_RE.test(value)) {
  // Same region fields as nominatimFor(), without building its objects (runs per place per search).
  let region;
  if (country === 'NL') region = 'nl|';
  else if (country === 'UK') region = `gb|${ukStateOf(lat, lon)}`;
  else region = `${borderCountryCode(lat, lon)}|`;
  let key = `${region}|${value}`;
  // Sunrise/sunset depend on position: 0.05° (~5 km) changes them by well under a minute.
  if (sun) key += `|${(Math.round(lat * 20) / 20).toFixed(2)},${(Math.round(lon * 20) / 20).toFixed(2)}`;
  return key;
}

/** Parsed opening_hours object for a memo key (null if unparseable). */
function parsedHours(key, value, lat, lon, country, sun) {
  let oh = ohMemo.get(key);
  if (oh !== undefined) return oh;
  try {
    const la = sun ? Math.round(lat * 20) / 20 : lat;
    const lo = sun ? Math.round(lon * 20) / 20 : lon;
    oh = new ohLib(value, nominatimFor(la, lo, country), { mode: 0 });
  } catch {
    oh = null;
  }
  if (ohMemo.size >= OH_MEMO_MAX) ohMemo.clear();
  ohMemo.set(key, oh);
  return oh;
}

/** Clear the opening-hours memo (tests). */
export function clearHoursMemo() {
  ohMemo.clear();
  evalMemo = { t: NaN, map: new Map() };
}

/**
 * Evaluate an opening_hours value. Needs loadHoursLib() to have resolved (findOpenPlaces
 * awaits it); before that every value is reported as unknown.
 * @returns {{known: boolean, open: boolean, closesAt: Date|null}}
 */
export function evaluateHours(value, lat, lon, now = new Date()) {
  return { ...hoursAt(value, lat, lon, now, countryOf(lat, lon)) };
}

const UNKNOWN_HOURS = Object.freeze({ known: false, open: false, closesAt: null });

/** evaluateHours() core: returns the shared memo entry (callers must not mutate it). */
function hoursAt(value, lat, lon, now, country) {
  if (typeof value !== 'string' || !ohLib) return UNKNOWN_HOURS;
  const v = value.trim();
  if (!v) return UNKNOWN_HOURS;
  const sun = SUN_RE.test(v);
  const key = hoursKey(v, lat, lon, country, sun);
  const t = now.getTime();
  if (evalMemo.t !== t) evalMemo = { t, map: new Map() };
  const hit = evalMemo.map.get(key);
  if (hit) return hit;
  const oh = parsedHours(key, v, lat, lon, country, sun);
  if (!oh) return UNKNOWN_HOURS;
  let r = UNKNOWN_HOURS;
  try {
    if (!oh.getUnknown(now)) {
      const open = !!oh.getState(now);
      let closesAt = null;
      if (open) {
        // Always bound the search: open-ended rules like "Mo-Su,PH 00:00+" make an unbounded
        // getNextChange loop forever (froze the page in Manchester, 2026-12-14).
        const next = oh.getNextChange(now, new Date(now.getTime() + NEXT_CHANGE_LIMIT_MS));
        if (next instanceof Date && !isNaN(next)) closesAt = next;
      }
      r = { known: true, open, closesAt };
    }
  } catch {
    r = UNKNOWN_HOURS;
  }
  evalMemo.map.set(key, r);
  return r;
}

// ---------------------------------------------------------------- place shaping

function isCannabisShop(t) {
  return (
    t.shop === 'cannabis' ||
    t.amenity === 'coffeeshop' ||
    SPIRITS_RE.test(t.cannabis || '') ||
    /^(yes|only)$/.test(t['cannabis:recreational'] || '')
  );
}

/** Bar / club modes: amenity matches and not access=private (same as F_BARS / F_CLUBS). */
function isVenue(t, mode) {
  if (t.access === 'private') return false;
  if (mode === 'bar') return BAR_AMENITIES.includes(t.amenity);
  if (mode === 'club') return t.amenity === 'nightclub';
  return false;
}

const VENUE_KINDS = { bar: 'Bar', pub: 'Pub', biergarten: 'Beer garden', nightclub: 'Nightclub' };

function kindOf(tags, country, mode) {
  if ((mode === 'bar' || mode === 'club') && VENUE_KINDS[tags.amenity]) return VENUE_KINDS[tags.amenity];
  if (isCannabisShop(tags)) return 'Coffeeshop';
  switch (tags.shop) {
    case 'alcohol': return country === 'NL' ? 'Slijterij' : 'Off-licence';
    case 'wine': return 'Wine shop';
    case 'beverages': return 'Drinks shop';
    case 'supermarket': return 'Supermarket';
    case 'convenience': return 'Convenience store';
    case 'newsagent': return 'Newsagent';
    case 'kiosk': return 'Kiosk';
    case 'deli': return 'Deli';
    default: return 'Shop';
  }
}

function addressOf(t) {
  const street = [t['addr:street'], t['addr:housenumber']].filter(Boolean).join(' ');
  const parts = [street || t['addr:place'], t['addr:city']].filter(Boolean);
  return parts.length ? parts.join(', ') : (t['addr:full'] || null);
}

function coordsOf(el) {
  if (Number.isFinite(el.lat) && Number.isFinite(el.lon)) return [el.lat, el.lon];
  if (el.center && Number.isFinite(el.center.lat) && Number.isFinite(el.center.lon)) {
    return [el.center.lat, el.center.lon];
  }
  return null;
}

/**
 * Whether a shop (alcohol mode) can be expected to sell spirits / hard liquor.
 * An explicit `drink:spirits=no` always excludes; `drink:spirits=yes|retail|only` includes.
 * NL: supermarkets and convenience stores may only sell drinks up to 15% ABV;
 * spirits are sold at a slijterij (shop=alcohol) or a wine/drinks shop tagged as such.
 * UK (and elsewhere): supermarkets, convenience stores, off-licences and drinks shops do;
 * wine merchants and newsagents/kiosks/delis only when tagged drink:spirits.
 */
export function sellsSpirits(tags, country) {
  const t = tags || {};
  const ds = t['drink:spirits'] || '';
  if (ds === 'no') return false;
  if (SPIRITS_RE.test(ds)) return true;
  if (country === 'NL') return t.shop === 'alcohol';
  return ['alcohol', 'beverages', 'supermarket', 'convenience'].includes(t.shop);
}

function matchesMode(mode, t) {
  if (mode === 'alcohol') {
    if (!t.shop || t.alcohol === 'no') return false;
    if (ALCOHOL_SHOPS.includes(t.shop)) return true;
    if (SPIRITS_RE.test(t['drink:spirits'] || '')) return true;
    return (
      UK_SMALL_SHOPS.includes(t.shop) &&
      ['beer', 'wine', 'spirits'].some((d) => DRINK_YES_RE.test(t[`drink:${d}`] || ''))
    );
  }
  if (mode === 'bar' || mode === 'club') return isVenue(t, mode);
  if (mode !== 'cannabis') return false;
  if (t['cannabis:recreational'] === 'no' || t['cannabis:cbd'] === 'only') return false;
  return isCannabisShop(t);
}

const OSM_TYPES = new Set(['node', 'way', 'relation']);

/** Turn raw Overpass elements into Place objects (unfiltered by open state). */
export function toPlaces(elements, opts) {
  return shapePlaces(elements, opts, null);
}

/**
 * toPlaces() core. `keep(hours)`, if given, drops a place before its object is built
 * (findOpenPlaces only wants open ones; most places are closed at night).
 */
function shapePlaces(elements, { lat, lon, mode, now = new Date(), spiritsOnly = false, maxDistance = Infinity }, keep) {
  const seen = new Set();
  const out = [];
  for (const el of elements || []) {
    try {
      const t = el.tags || {};
      if (!matchesMode(mode, t)) continue;
      const c = coordsOf(el);
      if (!c) continue;
      const id = `${el.type}/${el.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const [plat, plon] = c;
      const distance = haversine(lat, lon, plat, plon);
      if (distance > maxDistance) continue; // don't pay for opening-hours evaluation out of range
      const country = countryOf(plat, plon);
      // NL Alcoholwet: no alcohol sales at petrol stations.
      if (mode === 'alcohol' && country === 'NL' && t.amenity === 'fuel') continue;
      if (spiritsOnly && mode === 'alcohol' && !sellsSpirits(t, country)) continue;
      const hours = hoursAt(t.opening_hours, plat, plon, now, country);
      if (keep && !keep(hours)) continue;
      const kind = kindOf(t, country, mode);
      out.push({
        id,
        name: t.name || t.brand || kind,
        lat: plat,
        lon: plon,
        distance,
        bearing: bearing(lat, lon, plat, plon),
        kind,
        closesAt: hours.closesAt,
        hoursKnown: hours.known,
        open: hours.open,
        openingHours: t.opening_hours || null,
        address: addressOf(t),
        country,
        // 'osm', or the open dataset a tile's extra element came from ('overture': location
        // only, never opening hours, so such places are always hoursKnown=false).
        source: OSM_TYPES.has(el.type) ? 'osm' : String(t.source || el.type),
      });
    } catch {
      // Skip malformed element.
    }
  }
  return out;
}

// ---------------------------------------------------------------- ranking

// An hours-unknown place may be offered as an alternative ahead of farther known-open ones
// only when it is much closer than the nearest known-open place: both limits apply.
export const UNKNOWN_NEAR_RATIO = 1 / 3;
export const UNKNOWN_NEAR_MAX_M = 300;

/**
 * Order open / hours-unknown places (findOpenPlaces output) for display: known-open places
 * by distance, then hours-unknown ones by distance. The nearest known-open place always comes
 * first; one hours-unknown place that is much closer than it (< UNKNOWN_NEAR_RATIO of its
 * distance and < UNKNOWN_NEAR_MAX_M) is moved up to second place so it shows among the
 * alternatives. With no known-open place, hours-unknown places are simply sorted by distance.
 * `hoursKnown` places are assumed open (closed ones are dropped before). Returns a new array.
 */
export function rankPlaces(places) {
  const byDistance = (a, b) => a.distance - b.distance;
  const known = places.filter((p) => p.hoursKnown).sort(byDistance);
  const unknown = places.filter((p) => !p.hoursKnown).sort(byDistance);
  if (!known.length) return unknown;
  const near = unknown.length
    && unknown[0].distance < Math.min(known[0].distance * UNKNOWN_NEAR_RATIO, UNKNOWN_NEAR_MAX_M);
  if (!near) return [...known, ...unknown];
  return [known[0], unknown[0], ...known.slice(1), ...unknown.slice(1)];
}

// ---------------------------------------------------------------- main API

/**
 * @param {boolean} [opts.spiritsOnly=false] alcohol mode only: keep only places that
 *   sell spirits (see sellsSpirits). In NL this uses a narrower Overpass query
 *   (specialist shops); elsewhere the same query, filtered client-side. Radius
 *   expansion continues until an open spirits seller is found.
 * @param {number} [opts.deadlineMs=DEADLINE_MS] overall time budget; on expiry the
 *   friendly "Couldn't reach the map data server" error is thrown (unless hours-unknown
 *   places were already found: those are returned).
 * @param {boolean} [opts.includeUnknown=true] also return places whose opening hours are
 *   unknown (no or unparseable opening_hours; Overture extras), ranked after the known-open
 *   ones (see rankPlaces). They never stop radius expansion: the search widens until a
 *   known-open place is found, and returns hours-unknown places alone only when no radius
 *   has a known-open one. Places whose hours say closed are always excluded.
 * Data comes from the static tiles (TILES.md) when available, else Overpass.
 * @returns {Promise<{places: object[], radiusUsed: number, country: 'NL'|'UK'|null,
 *   source?: 'tiles'|'overpass', dataDate?: string|null}>} dataDate = tiles' meta.generated
 *   (source and dataDate are absent on the cannabis short-circuit).
 */
export async function findOpenPlaces({
  lat, lon, mode, now = new Date(), signal, includeUnknown = true, spiritsOnly = false,
  deadlineMs = DEADLINE_MS,
} = {}) {
  if (!MODES[mode]) throw new Error(`Unknown mode: ${mode}`);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('Your location is not available yet.');
  if (signal?.aborted) throw abortError();

  const country = countryOf(lat, lon);
  // Coffeeshops exist only in NL. From the UK or far from NL, don't search; near the
  // border (e.g. Belgium/Germany) search but keep only Dutch results.
  if (mode === 'cannabis' && (country === 'UK' || !nearNL(lat, lon))) {
    return { places: [], radiusUsed: 0, country };
  }
  const variant = queryVariant(mode, country, spiritsOnly);
  const keepHours = (h) => h.open || (includeUnknown && !h.known);

  // Combine caller signal with an overall deadline.
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, deadlineMs);
  // Latest radius step that found only hours-unknown places: the answer if no radius has a
  // known-open place (or the deadline hits while widening the search).
  let unknownOnly = null;

  try {
    // Opening-hours library and tile index load in parallel.
    const libP = loadHoursLib();
    libP.catch(() => {});
    // Static tiles first; Overpass only if meta.json or a needed tile can't be loaded.
    let meta = null;
    try {
      meta = await withSignal(loadMeta(), ctrl.signal);
    } catch (err) {
      if (!(err instanceof TileError)) throw err;
    }
    let source = meta ? 'tiles' : 'overpass';
    const done = (places, radiusUsed) => ({
      places, radiusUsed, country, source, dataDate: source === 'tiles' ? meta.generated : null,
    });
    let radiusUsed = RADII[RADII.length - 1];
    for (const radius of RADII) {
      let elements = null;
      if (source === 'tiles') {
        try {
          elements = await tileElements(meta, mode, variant, lat, lon, radius, ctrl.signal);
        } catch (err) {
          if (!(err instanceof TileError)) throw err;
          source = 'overpass';
        }
      }
      if (!elements) elements = await fetchElements(mode, variant, lat, lon, radius, ctrl.signal);
      if (!ohLib) await withSignal(libP, ctrl.signal);
      let places = shapePlaces(elements, { lat, lon, mode, now, spiritsOnly, maxDistance: radius * 1.05 }, keepHours);
      if (mode === 'cannabis') places = places.filter((p) => p.country === 'NL');
      if (places.some((p) => p.hoursKnown)) return done(rankPlaces(places), radius);
      if (places.length) unknownOnly = done(rankPlaces(places), radius);
      radiusUsed = radius;
    }
    return unknownOnly || done([], radiusUsed);
  } catch (err) {
    if (timedOut && !signal?.aborted && unknownOnly) return unknownOnly;
    if (timedOut && !signal?.aborted) {
      const e = new Error(FRIENDLY_ERROR);
      e.cause = err;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
