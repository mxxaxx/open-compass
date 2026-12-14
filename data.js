// Data layer: queries OpenStreetMap via Overpass, evaluates opening hours,
// returns open places sorted by distance.

import opening_hours from './vendor/opening_hours.mjs';
import { haversine, bearing } from './geo.js';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

export const RADII = [1500, 5000, 15000, 40000];
export const CACHE_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30000;

const ALCOHOL_SHOPS = ['alcohol', 'wine', 'beverages', 'supermarket', 'convenience'];

// Each filter is an Overpass tag-filter string applied to node, way and relation.
export const MODES = {
  alcohol: {
    id: 'alcohol',
    label: 'Alcohol',
    countries: ['NL', 'UK'],
    filters: [`["shop"~"^(${ALCOHOL_SHOPS.join('|')})$"]["alcohol"!="no"]`],
  },
  cannabis: {
    id: 'cannabis',
    label: 'Coffeeshop',
    countries: ['NL'],
    filters: [
      '["shop"="cannabis"]',
      '["amenity"="coffeeshop"]',
      '["cannabis"~"^(yes|retail|only)$"]',
    ],
  },
};

// ---------------------------------------------------------------- country

/** Rough country detection from bounding boxes. */
export function countryOf(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  // NL first: its box does not overlap the UK box (UK east edge 1.8 < NL west edge 3.2).
  if (lat >= 50.75 && lat <= 53.7 && lon >= 3.2 && lon <= 7.25) return 'NL';
  if (lat >= 49.8 && lat <= 60.9 && lon >= -8.7 && lon <= 1.8) return 'UK';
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

/** Build Overpass QL for a mode around a point. */
export function buildQuery(mode, lat, lon, radius) {
  const m = MODES[mode];
  if (!m) throw new Error(`Unknown mode: ${mode}`);
  const la = Number(lat).toFixed(6);
  const lo = Number(lon).toFixed(6);
  const r = Math.round(radius);
  const parts = [];
  for (const f of m.filters) {
    for (const type of ['node', 'way', 'relation']) {
      parts.push(`  ${type}${f}(around:${r},${la},${lo});`);
    }
  }
  return `[out:json][timeout:25];\n(\n${parts.join('\n')}\n);\nout center tags;`;
}

// ---------------------------------------------------------------- fetch + cache

const cache = new Map(); // key -> { time, elements }

export function clearCache() {
  cache.clear();
}

function cacheKey(mode, lat, lon, radius) {
  return `${mode}|${lat.toFixed(3)}|${lon.toFixed(3)}|${radius}`;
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
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: 'data=' + encodeURIComponent(query),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json || !Array.isArray(json.elements)) throw new Error('Bad response');
    // Overpass reports runtime errors/timeouts in `remark` with partial/no data.
    if (json.remark && /error|timed out/i.test(json.remark) && json.elements.length === 0) {
      throw new Error(json.remark);
    }
    return json.elements;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

let preferredEndpoint = 0;

async function fetchElements(mode, lat, lon, radius, signal) {
  const key = cacheKey(mode, lat, lon, radius);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_TTL_MS) return hit.elements;

  const query = buildQuery(mode, lat, lon, radius);
  const n = OVERPASS_ENDPOINTS.length;
  let lastErr;
  for (let i = 0; i < n; i++) {
    if (signal?.aborted) throw abortError();
    const idx = (preferredEndpoint + i) % n;
    try {
      const elements = await postOverpass(OVERPASS_ENDPOINTS[idx], query, signal);
      preferredEndpoint = idx;
      cache.set(key, { time: Date.now(), elements });
      if (cache.size > 40) cache.delete(cache.keys().next().value);
      return elements;
    } catch (err) {
      if (signal?.aborted) throw abortError();
      lastErr = err;
    }
  }
  const e = new Error("Couldn't reach the map data server. Try again in a moment.");
  e.cause = lastErr;
  throw e;
}

// ---------------------------------------------------------------- opening hours

function nominatimFor(lat, lon, country) {
  const nom = { lat: String(lat), lon: String(lon), address: {} };
  if (country === 'NL') nom.address = { country_code: 'nl', state: '' };
  else if (country === 'UK') nom.address = { country_code: 'gb', state: ukStateOf(lat, lon) };
  return nom;
}

/**
 * Evaluate an opening_hours value.
 * @returns {{known: boolean, open: boolean, closesAt: Date|null}}
 */
export function evaluateHours(value, lat, lon, now = new Date()) {
  const unknown = { known: false, open: false, closesAt: null };
  if (typeof value !== 'string' || !value.trim()) return unknown;
  try {
    const oh = new opening_hours(value.trim(), nominatimFor(lat, lon, countryOf(lat, lon)), { mode: 0 });
    if (oh.getUnknown(now)) return unknown;
    const open = !!oh.getState(now);
    let closesAt = null;
    if (open) {
      const next = oh.getNextChange(now);
      if (next instanceof Date && !isNaN(next)) closesAt = next;
    }
    return { known: true, open, closesAt };
  } catch {
    return unknown;
  }
}

// ---------------------------------------------------------------- place shaping

function kindOf(tags, country) {
  if (tags.shop === 'cannabis' || tags.amenity === 'coffeeshop' || /^(yes|retail|only)$/.test(tags.cannabis || '')) {
    return 'Coffeeshop';
  }
  switch (tags.shop) {
    case 'alcohol': return country === 'NL' ? 'Slijterij' : 'Off-licence';
    case 'wine': return 'Wine shop';
    case 'beverages': return 'Drinks shop';
    case 'supermarket': return 'Supermarket';
    case 'convenience': return 'Convenience store';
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
 * NL: supermarkets and convenience stores may only sell drinks up to 15% ABV;
 * spirits are sold at a slijterij (shop=alcohol) or a licensed wine/drinks shop.
 * UK (and elsewhere): supermarkets, convenience stores and off-licences all do.
 * An explicit `drink:spirits=no` always excludes.
 */
export function sellsSpirits(tags, country) {
  const t = tags || {};
  const ds = t['drink:spirits'] || '';
  if (ds === 'no') return false;
  if (country !== 'NL') return true;
  if (t.shop === 'alcohol') return true;
  if (t.shop === 'wine' || t.shop === 'beverages') return /^(yes|retail)$/.test(ds);
  return /^(yes|retail|only)$/.test(ds);
}

function matchesMode(mode, t) {
  if (mode === 'alcohol') return ALCOHOL_SHOPS.includes(t.shop) && t.alcohol !== 'no';
  return t.shop === 'cannabis' || t.amenity === 'coffeeshop' || /^(yes|retail|only)$/.test(t.cannabis || '');
}

/** Turn raw Overpass elements into Place objects (unfiltered by open state). */
export function toPlaces(elements, { lat, lon, mode, now = new Date(), spiritsOnly = false }) {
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
      const country = countryOf(plat, plon);
      if (spiritsOnly && mode === 'alcohol' && !sellsSpirits(t, country)) continue;
      const hours = evaluateHours(t.opening_hours, plat, plon, now);
      const kind = kindOf(t, country);
      out.push({
        id,
        name: t.name || t.brand || kind,
        lat: plat,
        lon: plon,
        distance: haversine(lat, lon, plat, plon),
        bearing: bearing(lat, lon, plat, plon),
        kind,
        closesAt: hours.closesAt,
        hoursKnown: hours.known,
        open: hours.open,
        openingHours: t.opening_hours || null,
        address: addressOf(t),
        country,
      });
    } catch {
      // Skip malformed element.
    }
  }
  return out;
}

// ---------------------------------------------------------------- main API

/**
 * @param {boolean} [opts.spiritsOnly=false] alcohol mode only: keep only places that
 *   sell spirits (see sellsSpirits). Same Overpass query/cache; filtered client-side,
 *   and radius expansion continues until an open spirits seller is found.
 * @returns {Promise<{places: object[], radiusUsed: number, country: 'NL'|'UK'|null}>}
 */
export async function findOpenPlaces({
  lat, lon, mode, now = new Date(), signal, includeUnknown = false, spiritsOnly = false,
} = {}) {
  if (!MODES[mode]) throw new Error(`Unknown mode: ${mode}`);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('Your location is not available yet.');
  if (signal?.aborted) throw abortError();

  const country = countryOf(lat, lon);
  // Coffeeshops exist only in NL. Searching from the UK is pointless; from an
  // unknown country (e.g. near the Belgian/German border) we still search but
  // keep only Dutch results.
  if (mode === 'cannabis' && country === 'UK') return { places: [], radiusUsed: 0, country };

  let radiusUsed = RADII[RADII.length - 1];
  for (const radius of RADII) {
    const elements = await fetchElements(mode, lat, lon, radius, signal);
    let places = toPlaces(elements, { lat, lon, mode, now, spiritsOnly }).filter(
      (p) => p.distance <= radius * 1.05 && (p.open || (includeUnknown && !p.hoursKnown)),
    );
    if (mode === 'cannabis') places = places.filter((p) => p.country === 'NL');
    if (places.length) {
      places.sort((a, b) => a.distance - b.distance || (a.hoursKnown === b.hoursKnown ? 0 : a.hoursKnown ? -1 : 1));
      return { places, radiusUsed: radius, country };
    }
    radiusUsed = radius;
  }
  return { places: [], radiusUsed, country };
}
