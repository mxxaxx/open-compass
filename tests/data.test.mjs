// Run: node tests/data.test.mjs   (no network; fetch is faked)
// opening_hours evaluates in the device local time zone (as on the phone); pin it to NL.
process.env.TZ = "Europe/Amsterdam";
import assert from 'node:assert/strict';
import { haversine, bearing, formatDistance, pointInPolygon } from '../geo.js';
import {
  MODES, countryOf, ukStateOf, buildQuery, evaluateHours, findOpenPlaces, clearCache, RADII, sellsSpirits,
  nearNL, resetEndpoints, queryVariant, OVERPASS_ENDPOINTS, matchesQuery, tileKeysFor,
  loadHoursLib, hoursLibReady, hoursKey, clearHoursMemo, toPlaces, prefetch, rankPlaces,
} from '../data.js';

// The opening_hours library is loaded lazily; findOpenPlaces awaits it, direct evaluateHours() callers must too.
assert.equal(hoursLibReady(), false);
assert.equal(evaluateHours('24/7', 52.37, 4.89).known, false); // not loaded yet -> unknown, never throws
await loadHoursLib();
assert.equal(hoursLibReady(), true);

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('ok  ', name); }
  catch (e) { console.error('FAIL', name, '\n', e); process.exitCode = 1; }
};

// ---- fake Overpass ---------------------------------------------------------
const AMS = { lat: 52.3731, lon: 4.8926 }; // Dam square
const off = (dLatM, dLonM) => ({ lat: AMS.lat + dLatM / 111320, lon: AMS.lon + dLonM / (111320 * Math.cos(AMS.lat * Math.PI / 180)) });

function overpassFixture() {
  const p = (m) => off(m.n || 0, m.e || 0);
  return [
    { type: 'node', id: 1, ...p({ n: 300 }), tags: { shop: 'supermarket', name: 'AH Dam', opening_hours: 'Mo-Sa 08:00-22:00; Su 10:00-18:00', 'addr:street': 'Damrak', 'addr:housenumber': '1', 'addr:city': 'Amsterdam' } },
    { type: 'way', id: 2, center: p({ e: 200 }), tags: { shop: 'alcohol', name: 'Gall & Gall', opening_hours: 'Mo-Sa 10:00-18:00' } }, // closed at 20:00
    { type: 'node', id: 3, ...p({ n: -100 }), tags: { shop: 'convenience', name: 'No hours' } }, // unknown
    { type: 'node', id: 4, ...p({ e: -50 }), tags: { shop: 'convenience', name: 'Halal shop', alcohol: 'no', opening_hours: '24/7' } }, // excluded
    { type: 'way', id: 5, center: p({ n: 900 }), tags: { shop: 'wine', name: 'Wijnhuis', opening_hours: 'Mo-Su 08:00-24:00' } },
    { type: 'node', id: 6, ...p({ e: 3000 }), tags: { shop: 'beverages', name: 'Far drinks', opening_hours: '24/7' } }, // outside 1500
    { type: 'node', id: 7, ...p({ n: 120 }), tags: { shop: 'convenience', name: 'Broken', opening_hours: 'garbage!!' } }, // unknown (unparseable)
    { type: 'node', id: 8, ...p({ n: 400 }), tags: { shop: 'supermarket', name: 'Jumbo', opening_hours: 'Mo-Fr 09:00-23:00; PH off' } },
    { type: 'way', id: 9, tags: { shop: 'supermarket', name: 'No center' } }, // no coords -> skipped
    { type: 'node', id: 10, ...p({ n: 60 }), tags: { shop: 'cannabis', name: 'The Bulldog', opening_hours: 'Mo-Su 09:00-01:00' } },
    { type: 'way', id: 11, center: p({ e: 700 }), tags: { amenity: 'cafe', cannabis: 'yes', name: 'Coffeeshop Smokey', opening_hours: 'Mo-Su 09:00-01:00' } },
    { type: 'node', id: 12, ...p({ n: 80 }), tags: { amenity: 'cafe', name: 'Normal cafe', opening_hours: '24/7' } },
  ];
}

let calls = [];
let responder = (body) => overpassFixture();
const HANG = Symbol('hang');
// Static tiles (GET, no body): served by `tileServer(name)` where name is the path after
// '/tiles/' (e.g. 'meta.json', '209_19.json'). Default: no tiles deployed (404).
let tileCalls = [];
let tileServer = () => 404;
const fetchTile = async (url) => {
  const href = String(url);
  const m = /\/tiles\/([^/?#]+)$/.exec(href);
  assert.ok(m, `unexpected GET ${href}`);
  tileCalls.push(m[1]);
  const r = tileServer(m[1]);
  if (r instanceof Error) throw r;
  if (typeof r === 'number') return { ok: false, status: r, json: async () => ({}) };
  if (r === 'badjson') return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } };
  return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(r)) };
};
globalThis.fetch = async (url, opts) => {
  if (!opts || opts.body === undefined) return fetchTile(url, opts);
  assert.ok(opts.body instanceof URLSearchParams, 'form-urlencoded body');
  assert.equal(opts.headers, undefined, 'no custom headers');
  const query = opts.body.get('data');
  calls.push({ url, query });
  const r = responder(query, url);
  if (r === HANG) {
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => {
      const e = new Error('Aborted'); e.name = 'AbortError'; reject(e);
    }, { once: true }));
  }
  if (r instanceof Error) throw r;
  if (typeof r === 'number') return { ok: false, status: r, json: async () => ({}) };
  if (r && !Array.isArray(r)) return { ok: true, status: 200, json: async () => ({ version: 0.6, ...r }) };
  return { ok: true, status: 200, json: async () => ({ version: 0.6, elements: r }) };
};
const reset = () => { clearCache(); resetEndpoints(); calls = []; tileCalls = []; tileServer = () => 404; };
const radiusOf = (q) => Number(/around:(\d+)/.exec(q)[1]);

// Wed 2026-12-16 20:00 Amsterdam (CET = UTC+1)
const WED_20 = new Date('2026-12-16T19:00:00Z');

// ---- geo -------------------------------------------------------------------
await test('haversine Amsterdam->Utrecht ≈ 35 km', () => {
  const d = haversine(52.3731, 4.8926, 52.0907, 5.1214);
  assert.ok(d > 34000 && d < 36000, d);
});
await test('bearing Amsterdam->Utrecht ≈ 150°', () => {
  const b = bearing(52.3731, 4.8926, 52.0907, 5.1214);
  assert.ok(Math.abs(b - 152) < 4, b);
});
await test('bearing cardinal directions & range', () => {
  assert.ok(Math.abs(bearing(52, 5, 53, 5) - 0) < 0.01);
  assert.ok(Math.abs(bearing(52, 5, 51, 5) - 180) < 0.01);
  assert.ok(Math.abs(bearing(0, 0, 0, 1) - 90) < 0.01);
  assert.ok(Math.abs(bearing(0, 0, 0, -1) - 270) < 0.01);
});
await test('formatDistance', () => {
  assert.equal(formatDistance(347), '350 m');
  assert.equal(formatDistance(1234), '1.2 km');
  assert.equal(formatDistance(23456), '23 km');
});

// ---- country ---------------------------------------------------------------
await test('countryOf', () => {
  assert.equal(countryOf(52.37, 4.9), 'NL');
  assert.equal(countryOf(51.5, -0.12), 'UK');
  assert.equal(countryOf(54.6, -5.93), 'UK'); // Belfast
  assert.equal(countryOf(48.85, 2.35), null); // Paris
  assert.equal(countryOf(52.52, 13.4), null); // Berlin
  // NL polygon incl. Wadden islands, Zeeland and Limburg
  for (const [n, la, lo] of [['Texel', 53.05, 4.8], ['Terschelling', 53.4, 5.3], ['Schiermonnikoog', 53.48, 6.2],
    ['Vlissingen', 51.44, 3.57], ['Cadzand', 51.37, 3.40], ['Maastricht', 50.85, 5.69], ['Venlo', 51.37, 6.17],
    ['Enschede', 52.22, 6.89], ['Groningen', 53.22, 6.57], ['Den Helder', 52.96, 4.76], ['Terneuzen', 51.33, 3.83]]) {
    assert.equal(countryOf(la, lo), 'NL', n);
  }
  // Neighbours inside the old NL box are not NL
  for (const [n, la, lo] of [['Brussels', 50.85, 4.35], ['Antwerp', 51.22, 4.40], ['Cologne', 50.94, 6.96],
    ['Aachen', 50.78, 6.08], ['Düsseldorf', 51.23, 6.78]]) {
    assert.equal(countryOf(la, lo), null, n);
  }
  // Northern Ireland is UK, Republic of Ireland is not
  assert.equal(countryOf(55.0, -7.32), 'UK'); // Derry
  assert.equal(countryOf(54.34, -7.64), 'UK'); // Enniskillen
  assert.equal(countryOf(53.35, -6.26), null); // Dublin
  assert.equal(countryOf(54.0, -6.4), null); // Dundalk
  assert.equal(countryOf(51.9, -8.47), null); // Cork
  // French coast inside the UK box
  assert.equal(countryOf(50.72, 1.61), null); // Boulogne
  assert.equal(countryOf(51.13, 1.31), 'UK'); // Dover
  // nearNL: widened NL box
  assert.equal(nearNL(50.85, 4.35), true); // Brussels
  assert.equal(nearNL(50.94, 6.96), true); // Cologne
  assert.equal(nearNL(48.85, 2.35), false); // Paris
  assert.equal(nearNL(51.5, -0.12), false); // London
  assert.equal(pointInPolygon(0.5, 0.5, [[0, 0], [1, 0], [1, 1], [0, 1]]), true);
  assert.equal(pointInPolygon(1.5, 0.5, [[0, 0], [1, 0], [1, 1], [0, 1]]), false);
  assert.equal(ukStateOf(55.95, -3.19), 'Scotland');
  assert.equal(ukStateOf(51.48, -3.18), 'Wales');
  assert.equal(ukStateOf(54.6, -5.93), 'Northern Ireland');
  assert.equal(ukStateOf(51.5, -0.12), 'England');
  assert.equal(ukStateOf(54.9, -2.93), 'England'); // Carlisle
});

// ---- opening hours ---------------------------------------------------------
await test('evaluateHours variants', () => {
  const [la, lo] = [AMS.lat, AMS.lon];
  assert.deepEqual(evaluateHours('24/7', la, lo, WED_20), { known: true, open: true, closesAt: null });
  const r = evaluateHours('Mo-Sa 08:00-22:00; Su 10:00-18:00', la, lo, WED_20);
  assert.equal(r.open, true); assert.equal(r.closesAt.toISOString(), '2026-12-16T21:00:00.000Z');
  assert.equal(evaluateHours('Mo-Su 08:00-24:00', la, lo, WED_20).open, true);
  assert.equal(evaluateHours('sunrise-sunset', la, lo, WED_20).open, false);
  assert.equal(evaluateHours('sunrise-sunset', la, lo, new Date('2026-12-16T12:00:00Z')).open, true);
  // Christmas Day 2026 is Friday: PH off -> closed (NL)
  assert.equal(evaluateHours('Mo-Fr 09:00-18:00; PH off', la, lo, new Date('2026-12-25T12:00:00Z')).open, false);
  assert.equal(evaluateHours('Mo-Fr 09:00-18:00; PH off', la, lo, new Date('2026-12-24T12:00:00Z')).open, true);
  // UK (England/Scotland) PH works with constituent-country state
  assert.equal(evaluateHours('Mo-Fr 09:00-18:00; PH off', 51.5, -0.12, new Date('2026-12-25T12:00:00Z')).open, false);
  assert.equal(evaluateHours('Mo-Fr 09:00-18:00; PH off', 55.95, -3.19, new Date('2026-12-25T12:00:00Z')).known, true);
  assert.equal(evaluateHours('garbage!!', la, lo, WED_20).known, false);
  assert.equal(evaluateHours(undefined, la, lo, WED_20).known, false);
  // PH outside NL/UK: guessed country (BE/DE/IE) so PH rules still evaluate
  const XMAS = new Date('2026-12-25T12:00:00Z');
  for (const [la2, lo2] of [[50.85, 4.35], [50.94, 6.96], [53.35, -6.26], [48.85, 2.35]]) {
    const h = evaluateHours('Mo-Fr 09:00-18:00; PH off', la2, lo2, XMAS);
    assert.equal(h.known, true); assert.equal(h.open, false);
  }
});

// ---- query -----------------------------------------------------------------
await test('buildQuery shape', () => {
  const q = buildQuery('alcohol', 52.3731, 4.8926, 1500);
  assert.match(q, /^\[out:json\]\[timeout:25\];/);
  assert.ok(q.includes('nwr["shop"~"^(alcohol|wine|beverages|supermarket|convenience)$"]["alcohol"!="no"](around:1500,52.373100,4.892600);'));
  assert.ok(!/\b(node|way|relation)\[/.test(q));
  assert.equal((q.match(/around:/g) || []).length, 1);
  assert.match(q, /out center tags qt;$/);
  for (const r of [5000, 15000]) assert.ok(buildQuery('alcohol', 52.37, 4.89, r).includes('supermarket|convenience'));
  // 40 km: specialist shops + drink:spirits only, longer timeout
  const far = buildQuery('alcohol', 52.3731, 4.8926, 40000);
  assert.match(far, /^\[out:json\]\[timeout:40\];/);
  assert.ok(!far.includes('supermarket'));
  assert.ok(far.includes('nwr["shop"~"^(alcohol|wine|beverages)$"]["alcohol"!="no"](around:40000,'));
  assert.ok(far.includes('nwr["shop"]["drink:spirits"~"^(yes|retail|only)$"](around:40000,'));
  // NL spiritsOnly: narrow query at every radius
  const nls = buildQuery('alcohol', 52.3731, 4.8926, 1500, { country: 'NL', spiritsOnly: true });
  assert.ok(!nls.includes('supermarket'));
  assert.ok(nls.includes('nwr["shop"]["drink:spirits"~"^(yes|retail|only)$"](around:1500,'));
  // UK: newsagents/kiosks/delis with drink:* tags
  const uk = buildQuery('alcohol', 51.5, -0.12, 1500, { country: 'UK' });
  assert.ok(uk.includes('nwr["shop"~"^(newsagent|kiosk|deli)$"][~"^drink:(beer|wine|spirits)$"~"^(yes|retail)$"](around:1500,'));
  assert.ok(uk.includes('supermarket|convenience'));
  assert.ok(!buildQuery('alcohol', 52.37, 4.89, 1500, { country: 'NL' }).includes('newsagent'));
  assert.equal(queryVariant('alcohol', 'NL', true), 'nl-spirits');
  assert.equal(queryVariant('alcohol', 'UK', true), 'uk');
  assert.equal(queryVariant('cannabis', 'NL', true), 'base');
  const c = buildQuery('cannabis', 52.3731, 4.8926, 5000);
  assert.equal((c.match(/around:5000/g) || []).length, 4);
  assert.ok(c.includes('nwr["cannabis:recreational"~"^(yes|only)$"](around:5000,'));
  // bars / clubs: one filter each, same at every radius and in every country
  for (const r of [1500, 40000]) {
    for (const country of ['NL', 'UK']) {
      const b = buildQuery('bar', 52.3731, 4.8926, r, { country, spiritsOnly: true });
      assert.equal((b.match(/around:/g) || []).length, 1);
      assert.ok(b.includes(`nwr["amenity"~"^(bar|pub|biergarten)$"]["access"!="private"](around:${r},`), b);
      const k = buildQuery('club', 52.3731, 4.8926, r, { country });
      assert.equal((k.match(/around:/g) || []).length, 1);
      assert.ok(k.includes(`nwr["amenity"="nightclub"]["access"!="private"](around:${r},`), k);
    }
  }
  assert.equal(queryVariant('bar', 'UK', true), 'base');
  assert.equal(queryVariant('club', 'NL', true), 'base');
});

// Fri 2026-12-18 / Sat 19 / Sun 20, Amsterdam (CET)
await test('evaluateHours: ranges past midnight (bars / clubs)', () => {
  const [la, lo] = [AMS.lat, AMS.lon];
  const at = (iso) => new Date(iso);
  const v = 'Fr-Sa 22:00-05:00';
  // Saturday 02:00 is open through Friday's range; closes 05:00 Saturday.
  const sat2 = evaluateHours(v, la, lo, at('2026-12-19T01:00:00Z'));
  assert.equal(sat2.known, true); assert.equal(sat2.open, true);
  assert.equal(sat2.closesAt.toISOString(), '2026-12-19T04:00:00.000Z');
  // Sunday 02:00 via Saturday's range
  assert.equal(evaluateHours(v, la, lo, at('2026-12-20T01:00:00Z')).open, true);
  // Friday 02:00: Thursday has no range -> closed
  assert.equal(evaluateHours(v, la, lo, at('2026-12-18T01:00:00Z')).open, false);
  // Saturday 06:00 closed, Friday 23:00 open
  assert.equal(evaluateHours(v, la, lo, at('2026-12-19T05:00:00Z')).open, false);
  assert.equal(evaluateHours(v, la, lo, at('2026-12-18T22:00:00Z')).open, true);
  // Typical pub: open past midnight on weekends, written as 24:00+ hours
  const pub = 'Mo-Th 12:00-01:00; Fr-Sa 12:00-03:00; Su 12:00-24:00';
  const fri1 = evaluateHours(pub, la, lo, at('2026-12-19T01:30:00Z')); // Sat 02:30
  assert.equal(fri1.open, true); assert.equal(fri1.closesAt.toISOString(), '2026-12-19T02:00:00.000Z');
  assert.equal(evaluateHours(pub, la, lo, at('2026-12-17T00:30:00Z')).open, false); // Thu 01:30 (Wed range ends 01:00)
  assert.equal(evaluateHours('Fr,Sa 23:00-06:00', 51.5, -0.12, at('2026-12-19T03:00:00Z')).open, true); // London Sat 03:00
});

// ---- findOpenPlaces ----------------------------------------------------------
await test('alcohol: filters open, excludes alcohol=no/unknown/closed, sorted', async () => {
  reset();
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, includeUnknown: false });
  assert.equal(res.country, 'NL');
  assert.equal(res.radiusUsed, 1500);
  assert.deepEqual(res.places.map((p) => p.name), ['AH Dam', 'Jumbo', 'Wijnhuis']);
  const ah = res.places[0];
  assert.equal(ah.id, 'node/1'); assert.equal(ah.kind, 'Supermarket');
  assert.equal(ah.hoursKnown, true); assert.ok(ah.closesAt instanceof Date);
  assert.equal(ah.address, 'Damrak 1, Amsterdam');
  assert.ok(Math.abs(ah.distance - 300) < 3, ah.distance);
  assert.ok(ah.bearing < 1 || ah.bearing > 359, ah.bearing);
  const wijn = res.places[2];
  assert.equal(wijn.id, 'way/5'); assert.equal(wijn.kind, 'Wine shop');
  for (let i = 1; i < res.places.length; i++) assert.ok(res.places[i].distance >= res.places[i - 1].distance);
  assert.equal(calls.length, 1);
});

await test('includeUnknown (default) adds unknown-hours places after known-open ones (not alcohol=no / closed)', async () => {
  reset();
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  const names = res.places.map((p) => p.name);
  assert.ok(names.includes('No hours') && names.includes('Broken'));
  assert.ok(!names.includes('Halal shop') && !names.includes('Gall & Gall'));
  assert.equal(res.places.find((p) => p.name === 'No hours').hoursKnown, false);
  assert.equal(res.radiusUsed, 1500);
  // Primary target is the nearest known-open place even though unknown ones are closer;
  // 'Broken' (120 m) is not < 1/3 of AH's 300 m, so it ranks after every known-open place.
  assert.equal(res.places[0].name, 'AH Dam');
  assert.deepEqual(names.slice(-1), ['Broken']);
  assert.deepEqual(res.places.filter((p) => p.hoursKnown).map((p) => p.name), ['AH Dam', 'Jumbo', 'Wijnhuis']);
  assert.equal(calls.length, 1);
});

await test('rankPlaces: known-open first; only a much closer (<1/3 and <300 m) unknown moves up to 2nd', () => {
  const P = (name, distance, hoursKnown = true) => ({ name, distance, hoursKnown });
  const names = (ps) => rankPlaces(ps).map((p) => p.name);
  // No unknown close enough: known by distance, then unknown by distance.
  assert.deepEqual(names([P('u1', 50, false), P('k2', 400), P('k1', 60), P('u2', 30, false)]),
    ['k1', 'k2', 'u2', 'u1']);
  // u (90 m) < 1/3 of 300 m and < 300 m -> alternative #1, never primary; only one moves up.
  assert.deepEqual(names([P('k2', 500), P('k1', 300), P('u', 90, false), P('u2', 95, false)]),
    ['k1', 'u', 'k2', 'u2']);
  // Much closer but not within 300 m -> stays after the known-open ones.
  assert.deepEqual(names([P('k1', 3000), P('u', 400, false)]), ['k1', 'u']);
  // Exactly 1/3 is not "much closer".
  assert.deepEqual(names([P('k1', 300), P('k2', 310), P('u', 100, false)]), ['k1', 'k2', 'u']);
  // No known-open place: unknowns by distance.
  assert.deepEqual(names([P('u2', 200, false), P('u1', 100, false)]), ['u1', 'u2']);
  assert.deepEqual(rankPlaces([]), []);
});

await test('unknown-hours places alone do not stop radius expansion; returned if nothing known is open', async () => {
  reset();
  const unknownOnly = [
    { type: 'node', id: 501, ...off(200, 0), tags: { shop: 'alcohol', name: 'Unknown near' } },
    { type: 'node', id: 502, ...off(0, 8000), tags: { shop: 'alcohol', name: 'Unknown far' } },
    { type: 'node', id: 503, ...off(0, 1000), tags: { shop: 'alcohol', name: 'Closed', opening_hours: 'Mo-Sa 09:00-12:00' } },
  ];
  responder = (q) => unknownOnly.filter((e) => haversine(AMS.lat, AMS.lon, e.lat, e.lon) <= radiusOf(q));
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(calls.map((c) => radiusOf(c.query)), RADII); // searched every radius for a known-open one
  assert.equal(res.radiusUsed, RADII[RADII.length - 1]);
  assert.deepEqual(res.places.map((p) => p.name), ['Unknown near', 'Unknown far']); // closed stays excluded
  assert.ok(res.places.every((p) => p.hoursKnown === false && p.source === 'osm'));
  // Known-open place at 3 km: expansion stops at 5 km; it is primary even though 'Unknown near' is closer.
  reset();
  const withOpen = [...unknownOnly, { type: 'node', id: 504, ...off(0, -3000), tags: { shop: 'alcohol', name: 'Open', opening_hours: '24/7' } }];
  responder = (q) => withOpen.filter((e) => haversine(AMS.lat, AMS.lon, e.lat, e.lon) <= radiusOf(q));
  const res2 = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res2.radiusUsed, 5000);
  assert.deepEqual(res2.places.map((p) => p.name), ['Open', 'Unknown near']); // 200 m < 1/3 of 3 km and < 300 m
  // spiritsOnly still applies to unknown-hours places (NL supermarket excluded).
  reset();
  responder = () => [{ type: 'node', id: 505, ...off(100, 0), tags: { shop: 'supermarket', name: 'AH no hours' } }];
  const res3 = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.deepEqual(res3.places, []);
  responder = () => overpassFixture();
});

await test('cache: same rounded position+radius within TTL -> no refetch', async () => {
  reset();
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  await findOpenPlaces({ lat: AMS.lat + 0.0001, lon: AMS.lon, mode: 'alcohol', now: WED_20 });
  assert.equal(calls.length, 1);
  await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 }); // different mode
  assert.equal(calls.length, 2);
});

await test('radius expansion until an open place is found', async () => {
  reset();
  // Only "Far drinks" (3 km, 24/7) is open on Sunday 03:00; it appears once radius >= 5000.
  const SUN_3AM = new Date('2026-12-20T02:00:00Z');
  responder = (q) => overpassFixture().filter((e) => {
    const c = e.center || e; return haversine(AMS.lat, AMS.lon, c.lat ?? 0, c.lon ?? 0) <= radiusOf(q);
  });
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: SUN_3AM });
  assert.deepEqual(calls.map((c) => radiusOf(c.query)), [1500, 5000]);
  assert.equal(res.radiusUsed, 5000);
  // Unknown-hours 'No hours' (100 m) is much closer than 'Far drinks' (3 km): alternative #1.
  assert.deepEqual(res.places.map((p) => p.name), ['Far drinks', 'No hours', 'Broken']);
  assert.equal(res.places[0].kind, 'Drinks shop');
  assert.ok(Math.abs(res.places[0].bearing - 90) < 1);
});

await test('nothing open anywhere -> empty after all radii', async () => {
  reset();
  responder = () => [];
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places, []);
  assert.deepEqual(calls.map((c) => radiusOf(c.query)), RADII);
  assert.equal(res.radiusUsed, 40000);
});

await test('cannabis mode: coffeeshops only; UK short-circuits', async () => {
  reset();
  responder = () => overpassFixture();
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(res.places.map((p) => p.name), ['The Bulldog', 'Coffeeshop Smokey']);
  assert.ok(res.places.every((p) => p.kind === 'Coffeeshop'));
  const uk = await findOpenPlaces({ lat: 51.5, lon: -0.12, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(uk, { places: [], radiusUsed: 0, country: 'UK' });
  const paris = await findOpenPlaces({ lat: 48.85, lon: 2.35, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(paris, { places: [], radiusUsed: 0, country: null });
  assert.equal(calls.length, 1);
});

await test('cannabis mode: recreational tag, excludes CBD-only / recreational=no', async () => {
  reset();
  const open = 'Mo-Su 09:00-01:00';
  responder = () => [
    { type: 'node', id: 401, ...off(100, 0), tags: { amenity: 'cafe', 'cannabis:recreational': 'yes', name: 'Rec', opening_hours: open } },
    { type: 'node', id: 402, ...off(200, 0), tags: { shop: 'cannabis', 'cannabis:cbd': 'only', name: 'CBD store', opening_hours: open } },
    { type: 'node', id: 403, ...off(300, 0), tags: { shop: 'cannabis', 'cannabis:recreational': 'no', name: 'Medical', opening_hours: open } },
    { type: 'node', id: 404, ...off(400, 0), tags: { shop: 'cannabis', name: 'Plain', opening_hours: open } },
  ];
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(res.places.map((p) => p.name), ['Rec', 'Plain']);
  assert.equal(res.places[0].kind, 'Coffeeshop');
});

await test('cannabis mode from Belgium near border: searches, keeps only NL results', async () => {
  reset();
  const ANTWERP = { lat: 51.22, lon: 4.40 };
  responder = () => [
    { type: 'node', id: 501, lat: 51.21, lon: 4.41, tags: { shop: 'cannabis', name: 'Antwerp CBD', opening_hours: '24/7' } },
    { type: 'node', id: 502, lat: 51.28, lon: 4.05, tags: { amenity: 'coffeeshop', name: 'Hulst', opening_hours: '24/7' } },
  ];
  const res = await findOpenPlaces({ ...ANTWERP, mode: 'cannabis', now: WED_20 });
  assert.equal(res.country, null);
  assert.deepEqual(res.places.map((p) => p.name), ['Hulst']);
  assert.ok(calls.length >= 1);
});

await test('endpoint order', () => {
  assert.deepEqual(OVERPASS_ENDPOINTS, [
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://maps.vk.com/osm/tools/overpass/api/interpreter',
  ]);
});

await test('endpoint fallback on HTTP 429 / network error', async () => {
  reset();
  let n = 0;
  responder = () => (++n === 1 ? 429 : n === 2 ? new TypeError('network') : overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.places.length, 5); // 3 open + 2 hours unknown
  assert.deepEqual(calls.map((c) => c.url), OVERPASS_ENDPOINTS);
});

await test('429/504 endpoint cools down and is skipped on the next request', async () => {
  reset();
  responder = (q, url) => (url === OVERPASS_ENDPOINTS[0] ? 504 : overpassFixture());
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(calls.map((c) => c.url), OVERPASS_ENDPOINTS.slice(0, 2));
  clearCache(); calls = [];
  responder = (q, url) => (url === OVERPASS_ENDPOINTS[1] ? 429 : overpassFixture());
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  // endpoint 0 still cooling -> skipped; 1 now 429 -> cooling; 2 answers
  assert.deepEqual(calls.map((c) => c.url), OVERPASS_ENDPOINTS.slice(1));
  clearCache(); calls = [];
  responder = () => overpassFixture();
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(calls.map((c) => c.url), [OVERPASS_ENDPOINTS[2]]);
});

await test('all endpoints cooling -> still tried', async () => {
  reset();
  responder = () => 429;
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 }), /Couldn't reach/);
  calls = [];
  responder = () => overpassFixture();
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.places.length, 5); // 3 open + 2 hours unknown
  assert.equal(calls.length, 1);
});

await test('runtime-error remark -> next endpoint, not cached', async () => {
  reset();
  responder = (q, url) => (url === OVERPASS_ENDPOINTS[0]
    ? { elements: overpassFixture().slice(0, 1), remark: 'runtime error: Query timed out in "query" at line 3 after 26 seconds.' }
    : overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.places.length, 5); // 3 open + 2 hours unknown
  assert.equal(calls.length, 2);
  reset();
  responder = () => ({ elements: [], remark: 'runtime error: out of memory' });
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 }), /Couldn't reach/);
  calls = [];
  responder = () => overpassFixture();
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(calls.length, 1); // failure was not cached
});

await test('overall deadline -> friendly error; caller abort -> AbortError', async () => {
  reset();
  responder = () => HANG;
  const t0 = Date.now();
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, deadlineMs: 50 }), /Couldn't reach the map data server/);
  assert.ok(Date.now() - t0 < 2000);
  reset();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, signal: ac.signal, deadlineMs: 5000 }), (e) => e.name === 'AbortError');
});

await test('all endpoints fail -> friendly error', async () => {
  reset();
  responder = () => 504;
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 }), /Couldn't reach the map data server/);
  assert.equal(calls.length, 9); // 3 passes x 3 endpoints
});

await test('abort signal respected', async () => {
  reset();
  responder = () => overpassFixture();
  const ac = new AbortController(); ac.abort();
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.equal(calls.length, 0);
});

// ---- spiritsOnly ------------------------------------------------------------
const LDN = { lat: 51.5074, lon: -0.1278 };
const offAt = (o, dLatM, dLonM) => ({ lat: o.lat + dLatM / 111320, lon: o.lon + dLonM / (111320 * Math.cos(o.lat * Math.PI / 180)) });

await test('sellsSpirits rules', () => {
  assert.equal(sellsSpirits({ shop: 'supermarket' }, 'NL'), false);
  assert.equal(sellsSpirits({ shop: 'convenience' }, 'NL'), false);
  assert.equal(sellsSpirits({ shop: 'supermarket', 'drink:spirits': 'yes' }, 'NL'), true);
  assert.equal(sellsSpirits({ shop: 'alcohol' }, 'NL'), true);
  assert.equal(sellsSpirits({ shop: 'wine' }, 'NL'), false);
  assert.equal(sellsSpirits({ shop: 'wine', 'drink:spirits': 'retail' }, 'NL'), true);
  assert.equal(sellsSpirits({ shop: 'beverages', 'drink:spirits': 'yes' }, 'NL'), true);
  assert.equal(sellsSpirits({ shop: 'supermarket' }, 'UK'), true);
  assert.equal(sellsSpirits({ shop: 'wine' }, 'UK'), false);
  assert.equal(sellsSpirits({ shop: 'wine', 'drink:spirits': 'yes' }, 'UK'), true);
  assert.equal(sellsSpirits({ shop: 'alcohol' }, 'UK'), true);
  assert.equal(sellsSpirits({ shop: 'newsagent', 'drink:beer': 'yes' }, 'UK'), false);
  assert.equal(sellsSpirits({ shop: 'newsagent', 'drink:spirits': 'retail' }, 'UK'), true);
  assert.equal(sellsSpirits({ shop: 'alcohol', 'drink:spirits': 'no' }, 'NL'), false);
  assert.equal(sellsSpirits({ shop: 'convenience', 'drink:spirits': 'no' }, 'UK'), false);
});

await test('spiritsOnly NL: supermarkets/wine/fuel excluded, slijterij kept; narrow query, own cache', async () => {
  reset();
  const open = 'Mo-Su 08:00-24:00';
  responder = () => [
    { type: 'node', id: 101, ...off(100, 0), tags: { shop: 'supermarket', name: 'AH', opening_hours: open } },
    { type: 'node', id: 102, ...off(200, 0), tags: { shop: 'convenience', name: 'Spar', opening_hours: open } },
    { type: 'node', id: 103, ...off(300, 0), tags: { shop: 'alcohol', name: 'Gall & Gall', opening_hours: open } },
    { type: 'node', id: 104, ...off(400, 0), tags: { shop: 'wine', name: 'Wijnhuis', opening_hours: open } },
    { type: 'node', id: 105, ...off(500, 0), tags: { shop: 'beverages', 'drink:spirits': 'yes', name: 'Drankenhandel', opening_hours: open } },
    { type: 'node', id: 106, ...off(600, 0), tags: { shop: 'alcohol', 'drink:spirits': 'no', name: 'Bierwinkel', opening_hours: open } },
    { type: 'node', id: 107, ...off(700, 0), tags: { shop: 'alcohol', amenity: 'fuel', name: 'Tankstation', opening_hours: open } },
  ];
  const all = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(all.places.length, 6); // fuel station dropped in NL
  assert.ok(!all.places.some((p) => p.name === 'Tankstation'));
  assert.ok(calls[0].query.includes('supermarket'));
  const sp = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.deepEqual(sp.places.map((p) => p.name), ['Gall & Gall', 'Drankenhandel']);
  assert.equal(sp.places[0].kind, 'Slijterij');
  assert.equal(calls.length, 2); // separate narrow query + cache entry
  assert.ok(!calls[1].query.includes('supermarket'));
  assert.ok(calls[1].query.includes('drink:spirits'));
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.equal(calls.length, 2); // both cached
});

await test('UK: petrol-station shops kept; newsagents with drink tags included', async () => {
  reset();
  responder = () => [
    { type: 'node', id: 211, ...offAt(LDN, 100, 0), tags: { shop: 'convenience', amenity: 'fuel', name: 'BP', opening_hours: '24/7' } },
    { type: 'node', id: 212, ...offAt(LDN, 200, 0), tags: { shop: 'newsagent', 'drink:beer': 'yes', name: 'News & Booze', opening_hours: '24/7' } },
    { type: 'node', id: 213, ...offAt(LDN, 300, 0), tags: { shop: 'newsagent', name: 'Just papers', opening_hours: '24/7' } },
    { type: 'node', id: 214, ...offAt(LDN, 400, 0), tags: { shop: 'kiosk', 'drink:spirits': 'yes', name: 'Kiosk', opening_hours: '24/7' } },
  ];
  const res = await findOpenPlaces({ ...LDN, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places.map((p) => p.name), ['BP', 'News & Booze', 'Kiosk']);
  assert.equal(res.places[1].kind, 'Newsagent');
  assert.ok(calls[0].query.includes('newsagent'));
  const sp = await findOpenPlaces({ ...LDN, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.deepEqual(sp.places.map((p) => p.name), ['BP', 'Kiosk']);
  assert.equal(calls.length, 1); // UK spiritsOnly shares the query
});

await test('spiritsOnly UK: supermarket/convenience kept, plain wine shop and drink:spirits=no excluded', async () => {
  reset();
  responder = () => [
    { type: 'node', id: 201, ...offAt(LDN, 100, 0), tags: { shop: 'supermarket', name: 'Tesco', opening_hours: '24/7' } },
    { type: 'node', id: 202, ...offAt(LDN, 200, 0), tags: { shop: 'convenience', name: 'Costcutter', opening_hours: '24/7' } },
    { type: 'node', id: 203, ...offAt(LDN, 300, 0), tags: { shop: 'wine', name: 'Majestic', opening_hours: '24/7' } },
    { type: 'node', id: 204, ...offAt(LDN, 400, 0), tags: { shop: 'convenience', 'drink:spirits': 'no', name: 'Beer only', opening_hours: '24/7' } },
    { type: 'node', id: 205, ...offAt(LDN, 500, 0), tags: { shop: 'wine', 'drink:spirits': 'yes', name: 'Whisky Exchange', opening_hours: '24/7' } },
  ];
  const res = await findOpenPlaces({ ...LDN, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.equal(res.country, 'UK');
  assert.deepEqual(res.places.map((p) => p.name), ['Tesco', 'Costcutter', 'Whisky Exchange']);
});

await test('spiritsOnly: radius expands past nearby NL supermarkets', async () => {
  reset();
  const fixture = [
    { type: 'node', id: 301, ...off(200, 0), tags: { shop: 'supermarket', name: 'AH', opening_hours: '24/7' } },
    { type: 'node', id: 302, ...off(800, 0), tags: { shop: 'convenience', name: 'Spar', opening_hours: '24/7' } },
    { type: 'node', id: 303, ...off(0, 4000), tags: { shop: 'alcohol', name: 'Slijterij Oost', opening_hours: '24/7' } },
  ];
  responder = (q) => fixture.filter((e) => haversine(AMS.lat, AMS.lon, e.lat, e.lon) <= radiusOf(q));
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.deepEqual(calls.map((c) => radiusOf(c.query)), [1500, 5000]);
  assert.equal(res.radiusUsed, 5000);
  assert.deepEqual(res.places.map((p) => p.name), ['Slijterij Oost']);
  // Without the flag the broad query finds the 1500 m supermarket.
  const plain = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(plain.radiusUsed, 1500);
  assert.equal(calls.length, 3);
});

await test('spiritsOnly ignored in cannabis mode', async () => {
  reset();
  responder = () => overpassFixture();
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20, spiritsOnly: true });
  assert.deepEqual(res.places.map((p) => p.name), ['The Bulldog', 'Coffeeshop Smokey']);
});

// ---- static tiles ------------------------------------------------------------
const tkey = (lat, lon) => `${Math.floor(lat / 0.25)}_${Math.floor(lon / 0.25)}`;
const GENERATED = '2026-12-14T03:40:00Z';
/** Serve `elements` as tiles: each goes in the tile containing its (center) point. */
function serveTiles(elements, extraTiles = []) {
  const byKey = new Map(extraTiles.map((k) => [k, []]));
  for (const e of elements) {
    const c = e.center || e;
    if (!Number.isFinite(c.lat)) continue;
    const k = tkey(c.lat, c.lon);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const meta = { version: 1, generated: GENERATED, tileSize: 0.25, count: elements.length, tiles: [...byKey.keys()] };
  return (name) => {
    if (name === 'meta.json') return meta;
    const k = name.replace(/\.json$/, '');
    return byKey.has(k) ? { elements: byKey.get(k) } : 404;
  };
}

// Tiny evaluator for the Overpass tag filters buildQuery emits, to check matchesQuery against.
function overpassMatches(filter, tags) {
  for (const [, body] of filter.matchAll(/\[([^\]]*)\]/g)) {
    let m;
    if ((m = /^~"(.*)"~"(.*)"$/.exec(body))) {
      const kr = new RegExp(m[1]); const vr = new RegExp(m[2]);
      if (!Object.entries(tags).some(([k, v]) => kr.test(k) && vr.test(v))) return false;
    } else if ((m = /^"([^"]+)"!="(.*)"$/.exec(body))) {
      if (tags[m[1]] === m[2]) return false;
    } else if ((m = /^"([^"]+)"="(.*)"$/.exec(body))) {
      if (tags[m[1]] !== m[2]) return false;
    } else if ((m = /^"([^"]+)"~"(.*)"$/.exec(body))) {
      if (!(m[1] in tags) || !new RegExp(m[2]).test(tags[m[1]])) return false;
    } else if ((m = /^"([^"]+)"$/.exec(body))) {
      if (!(m[1] in tags)) return false;
    } else throw new Error(`unparsed filter ${body}`);
  }
  return true;
}
const queryFilters = (mode, variant) =>
  [...buildQuery(mode, 52, 5, 1500, { variant }).matchAll(/nwr(.*)\(around:/g)].map((m) => m[1]);

await test('matchesQuery agrees with the Overpass filters for many tag combos', () => {
  const dims = {
    shop: [undefined, 'alcohol', 'wine', 'beverages', 'supermarket', 'convenience', 'newsagent', 'kiosk', 'deli', 'cannabis', 'bakery', ''],
    alcohol: [undefined, 'no', 'yes'],
    'drink:spirits': [undefined, 'yes', 'retail', 'only', 'no'],
    'drink:beer': [undefined, 'yes', 'no'],
    'drink:wine': [undefined, 'retail'],
    amenity: [undefined, 'coffeeshop', 'cafe', 'fuel', 'bar', 'pub', 'biergarten', 'nightclub'],
    access: [undefined, 'private', 'yes'],
    cannabis: [undefined, 'yes', 'only', 'no'],
    'cannabis:recreational': [undefined, 'yes', 'only', 'no'],
  };
  let combos = [{}];
  for (const [k, vals] of Object.entries(dims)) {
    combos = combos.flatMap((t) => vals.map((v) => (v === undefined ? t : { ...t, [k]: v })));
  }
  const cases = [['alcohol', 'base'], ['alcohol', 'uk'], ['alcohol', 'nl-spirits'], ['cannabis', 'base'], ['bar', 'base'], ['club', 'base']];
  let positives = 0;
  const perMode = {};
  for (const [mode, variant] of cases) {
    const filters = queryFilters(mode, variant);
    assert.ok(filters.length >= 1);
    for (const tags of combos) {
      const want = filters.some((f) => overpassMatches(f, tags));
      if (want) { positives++; perMode[mode] = (perMode[mode] || 0) + 1; }
      assert.equal(matchesQuery(tags, mode, variant), want, `${mode}/${variant} ${JSON.stringify(tags)}`);
    }
  }
  assert.ok(positives > 1000 && combos.length > 50000, `${positives} / ${combos.length}`);
  for (const [mode] of cases) assert.ok(perMode[mode] > 100, `${mode}: ${perMode[mode]}`);
});

await test('tileKeysFor: bbox keys incl. negative lon (UK west)', () => {
  assert.equal(tkey(52.3731, 4.8926), '209_19');
  assert.equal(tkey(52.48, -1.5), '209_-6');
  assert.equal(tkey(52.48, -1.51), '209_-7');
  const keys = tileKeysFor(52.48, -1.45, 1500);
  assert.deepEqual(keys.sort(), ['209_-6']);
  const wide = tileKeysFor(52.26, 4.8926, 1500);
  assert.deepEqual(wide.sort(), ['208_19', '209_19']);
  assert.deepEqual(tileKeysFor(52.26, 4.8926, 1500, 0.25, new Set(['209_19'])), ['209_19']);
  assert.equal(tileKeysFor(52.37, 4.89, 40000).length, 15); // 3 rows x 5 cols
});

await test('tiles: used first, Overpass not called; same places as Overpass path', async () => {
  reset();
  tileServer = serveTiles(overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(calls.length, 0);
  assert.equal(res.source, 'tiles');
  assert.equal(res.dataDate, GENERATED);
  assert.equal(res.radiusUsed, 1500);
  assert.equal(res.country, 'NL');
  assert.deepEqual(res.places.filter((p) => p.hoursKnown).map((p) => p.name), ['AH Dam', 'Jumbo', 'Wijnhuis']);
  assert.ok(tileCalls.includes('meta.json') && tileCalls.includes('209_19.json'));
  // Same data via Overpass gives the same places.
  reset();
  responder = () => overpassFixture();
  const ov = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(ov.source, 'overpass');
  assert.equal(ov.dataDate, null);
  assert.deepEqual(ov.places.map((p) => p.id), res.places.map((p) => p.id));
});

await test('tiles: compact format (top-level lat/lon for ways, 5 decimals, no postcode) = old format', async () => {
  // build_tiles.py tile_element(): what every app version must read the same as the old format.
  const r5 = (x) => Math.round(x * 1e5) / 1e5;
  const compact = (e) => {
    const c = e.center || e;
    const { 'addr:postcode': _pc, ...tags } = e.tags || {};
    return { type: e.type, id: e.id, lat: r5(c.lat), lon: r5(c.lon), tags };
  };
  const old = overpassFixture();
  assert.ok(old.some((e) => e.center), 'fixture has a center-style element');
  const results = [];
  for (const elements of [old, old.map(compact)]) {
    for (const mode of ['alcohol', 'cannabis']) {
      reset();
      tileServer = serveTiles(elements);
      const res = await findOpenPlaces({ ...AMS, mode, now: WED_20 });
      assert.equal(res.source, 'tiles');
      assert.equal(calls.length, 0);
      results.push(res.places.map((p) => ({ ...p, lat: undefined, lon: undefined, distance: undefined, bearing: undefined, d: p.distance })));
    }
  }
  for (let i = 0; i < 2; i++) {
    const [a, b] = [results[i], results[i + 2]];
    assert.deepEqual(b.map((p) => ({ ...p, d: 0 })), a.map((p) => ({ ...p, d: 0 })));
    a.forEach((p, j) => assert.ok(Math.abs(p.d - b[j].d) < 1.5, `${p.id}: ${p.d} vs ${b[j].d}`)); // 5 dp ~ 1.1 m
  }
  assert.ok(results[0].length > 0 && results[1].length > 0);
});

await test('tiles: radius filter across tile borders', async () => {
  reset();
  const U = { lat: 52.26, lon: 4.8926 }; // tile 209_19, 1.1 km north of the 208/209 border
  const near = { type: 'node', id: 601, lat: 52.249, lon: 4.8926, tags: { shop: 'supermarket', name: 'Near south', opening_hours: '24/7' } };
  const far = { type: 'node', id: 602, lat: 52.244, lon: 4.8926, tags: { shop: 'supermarket', name: 'Far south', opening_hours: '24/7' } };
  assert.equal(tkey(near.lat, near.lon), '208_19');
  assert.ok(haversine(U.lat, U.lon, near.lat, near.lon) < 1500);
  assert.ok(haversine(U.lat, U.lon, far.lat, far.lon) > 1500 * 1.05);
  tileServer = serveTiles([near, far], ['209_19']);
  const res = await findOpenPlaces({ ...U, mode: 'alcohol', now: WED_20 });
  assert.equal(res.source, 'tiles');
  assert.equal(res.radiusUsed, 1500);
  assert.deepEqual(res.places.map((p) => p.name), ['Near south']);
  assert.equal(calls.length, 0);
});

await test('tiles: UK west (negative lon key) with newsagent drink:* variant', async () => {
  reset();
  const U = { lat: 52.48, lon: -1.45 };
  const els = [
    { type: 'node', id: 701, lat: 52.481, lon: -1.46, tags: { shop: 'newsagent', 'drink:beer': 'yes', name: 'Corner News', opening_hours: '24/7' } },
    { type: 'way', id: 702, center: { lat: 52.479, lon: -1.452 }, tags: { shop: 'newsagent', name: 'Papers only', opening_hours: '24/7' } },
  ];
  tileServer = serveTiles(els);
  const res = await findOpenPlaces({ ...U, mode: 'alcohol', now: WED_20 });
  assert.equal(res.country, 'UK');
  assert.equal(res.source, 'tiles');
  assert.deepEqual(res.places.map((p) => p.name), ['Corner News']);
  assert.ok(tileCalls.includes('209_-6.json'));
  assert.equal(calls.length, 0);
});

await test('tiles: spiritsOnly NL expands past supermarkets to a slijterij', async () => {
  reset();
  tileServer = serveTiles([
    { type: 'node', id: 301, ...off(200, 0), tags: { shop: 'supermarket', name: 'AH', opening_hours: '24/7' } },
    { type: 'node', id: 302, ...off(800, 0), tags: { shop: 'convenience', name: 'Spar', opening_hours: '24/7', 'drink:spirits': 'no' } },
    { type: 'node', id: 304, ...off(1000, 0), tags: { shop: 'wine', name: 'Wine only', opening_hours: '24/7' } },
    { type: 'node', id: 303, ...off(0, 4000), tags: { shop: 'alcohol', name: 'Slijterij Oost', opening_hours: '24/7' } },
  ]);
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.equal(res.source, 'tiles');
  assert.equal(res.radiusUsed, 5000);
  assert.deepEqual(res.places.map((p) => p.name), ['Slijterij Oost']);
  const plain = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(plain.places.map((p) => p.name), ['AH', 'Spar', 'Wine only']);
  assert.equal(calls.length, 0);
});

await test('tiles: NL petrol station excluded', async () => {
  reset();
  tileServer = serveTiles([
    { type: 'node', id: 801, ...off(100, 0), tags: { shop: 'convenience', amenity: 'fuel', name: 'Shell', opening_hours: '24/7' } },
    { type: 'node', id: 802, ...off(300, 0), tags: { shop: 'convenience', name: 'Spar', opening_hours: '24/7' } },
  ]);
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places.map((p) => p.name), ['Spar']);
});

await test('tiles: cannabis mode', async () => {
  reset();
  tileServer = serveTiles([
    ...overpassFixture(),
    { type: 'node', id: 402, ...off(200, 0), tags: { shop: 'cannabis', 'cannabis:cbd': 'only', name: 'CBD store', opening_hours: 'Mo-Su 09:00-01:00' } },
  ]);
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 });
  assert.equal(res.source, 'tiles');
  assert.deepEqual(res.places.map((p) => p.name), ['The Bulldog', 'Coffeeshop Smokey']);
  assert.equal(calls.length, 0);
});

await test('tiles: nothing within 40 km is authoritative (no Overpass)', async () => {
  reset();
  tileServer = serveTiles([], ['209_19']);
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places, []);
  assert.equal(res.radiusUsed, 40000);
  assert.equal(res.source, 'tiles');
  assert.equal(calls.length, 0);
});

await test('tiles: meta 404 / bad meta / bad JSON -> Overpass fallback', async () => {
  for (const bad of [404, 'badjson', { version: 2, tiles: [] }, { version: 1, tileSize: 0.25 }, new TypeError('offline')]) {
    reset();
    responder = () => overpassFixture();
    tileServer = (name) => (name === 'meta.json' ? bad : 500);
    const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
    assert.equal(res.source, 'overpass', String(bad));
    assert.equal(res.dataDate, null);
    assert.equal(res.places.length, 5); // 3 open + 2 hours unknown
    assert.equal(calls.length, 1);
    assert.deepEqual(tileCalls, ['meta.json']);
  }
});

await test('tiles: tile 500 -> Overpass fallback; failed tile is retried later', async () => {
  reset();
  responder = () => overpassFixture();
  const ok = serveTiles(overpassFixture());
  tileServer = (name) => (name === '209_19.json' ? 500 : ok(name));
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.source, 'overpass');
  assert.equal(res.places.length, 5); // 3 open + 2 hours unknown
  assert.equal(calls.length, 1);
  // Tile comes back: failure was not memoised; meta was.
  tileServer = ok;
  calls = []; tileCalls = [];
  const again = await findOpenPlaces({ lat: AMS.lat + 0.01, lon: AMS.lon, mode: 'alcohol', now: WED_20 });
  assert.equal(again.source, 'tiles');
  assert.equal(calls.length, 0);
  assert.deepEqual(tileCalls, ['209_19.json']);
});

await test('tiles: memoised across radius steps and repeated calls', async () => {
  reset();
  const SUN_3AM = new Date('2026-12-20T02:00:00Z');
  tileServer = serveTiles(overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: SUN_3AM });
  assert.equal(res.radiusUsed, 5000);
  assert.deepEqual(res.places.map((p) => p.name), ['Far drinks', 'No hours', 'Broken']);
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: SUN_3AM });
  await findOpenPlaces({ ...AMS, mode: 'cannabis', now: SUN_3AM });
  const counts = {};
  for (const t of tileCalls) counts[t] = (counts[t] || 0) + 1;
  assert.ok(Object.values(counts).every((n) => n === 1), JSON.stringify(counts));
  assert.equal(counts['meta.json'], 1);
  assert.equal(calls.length, 0);
});

await test('tiles: caller abort during tile load -> AbortError', async () => {
  reset();
  const ok = serveTiles(overpassFixture());
  let release;
  const gate = new Promise((r) => { release = r; });
  tileServer = ok;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('209_19.json')) await gate;
    return origFetch(url, opts);
  };
  try {
    const ctrl = new AbortController();
    const p = findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 20);
    await assert.rejects(p, (e) => e.name === 'AbortError');
    release();
    // The shared tile fetch still completes and is reused.
    const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
    assert.equal(res.source, 'tiles');
    assert.equal(tileCalls.filter((t) => t === '209_19.json').length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('prefetch: warms meta + first-radius tiles, findOpenPlaces reuses them', async () => {
  reset();
  tileServer = serveTiles(overpassFixture());
  prefetch(AMS.lat, AMS.lon);
  await new Promise((r) => setTimeout(r, 20));
  const before = tileCalls.length;
  assert.ok(tileCalls.includes('meta.json') && tileCalls.includes('209_19.json'), JSON.stringify(tileCalls));
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.source, 'tiles');
  assert.equal(tileCalls.length, before); // nothing fetched twice
  prefetch(NaN, NaN); // never throws
});

await test('tiles: radius cut matches haversine exactly (bbox prefilter never drops a place)', async () => {
  reset();
  // Deterministic points scattered 1.3-1.7 km around Dam square, all open: exactly those within 1500 m count.
  const els = [];
  for (let i = 0; i < 400; i++) {
    const a = (i * 137.508) * Math.PI / 180;
    const r = 1300 + ((i * 7919) % 400);
    els.push({ type: 'node', id: 9000 + i, ...off(r * Math.cos(a), r * Math.sin(a)), tags: { shop: 'supermarket', opening_hours: '24/7' } });
  }
  tileServer = serveTiles(els);
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.source, 'tiles');
  assert.equal(res.radiusUsed, 1500);
  const want = els.filter((e) => haversine(AMS.lat, AMS.lon, e.lat, e.lon) <= 1500).map((e) => `node/${e.id}`);
  assert.ok(want.length > 50 && want.length < 400, want.length);
  assert.deepEqual(res.places.map((p) => p.id).sort(), want.sort());
  // Same tiles, other filter (cached separately per mode/variant).
  const can = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(can.places, []);
});

await test('hoursKey: region part unchanged (NL / UK nations / border guesses)', () => {
  assert.equal(hoursKey('24/7', 52.37, 4.89), 'nl||24/7');
  assert.equal(hoursKey('24/7', 51.5, -0.12), 'gb|England|24/7');
  assert.equal(hoursKey('24/7', 55.95, -3.19), 'gb|Scotland|24/7');
  assert.equal(hoursKey('24/7', 54.6, -5.93), 'gb|Northern Ireland|24/7');
  assert.equal(hoursKey('24/7', 50.85, 4.35), 'be||24/7'); // Brussels
  assert.equal(hoursKey('24/7', 50.94, 6.96), 'de||24/7'); // Cologne
  assert.equal(hoursKey('24/7', 53.35, -6.26), 'ie||24/7'); // Dublin
  assert.equal(hoursKey('sunrise-sunset', 52.37, 4.89), 'nl||sunrise-sunset|52.35,4.90');
});

await test('opening hours memo: shared strings parsed once per region, results identical', () => {
  clearHoursMemo();
  const [la, lo] = [AMS.lat, AMS.lon];
  // Same region -> same key; sun-based values are keyed by rounded position too.
  assert.equal(hoursKey('Mo-Sa 08:00-22:00', la, lo), hoursKey('Mo-Sa 08:00-22:00', la + 0.2, lo + 0.3));
  assert.notEqual(hoursKey('Mo-Sa 08:00-22:00', la, lo), hoursKey('Mo-Sa 08:00-22:00', 51.5, -0.12));
  assert.notEqual(hoursKey('Mo-Fr 09:00-18:00', 51.5, -0.12), hoursKey('Mo-Fr 09:00-18:00', 55.95, -3.19)); // England vs Scotland PH
  assert.notEqual(hoursKey('sunrise-sunset', la, lo), hoursKey('sunrise-sunset', la + 0.2, lo));
  assert.equal(hoursKey('sunrise-sunset', la, lo), hoursKey('sunrise-sunset', la + 0.001, lo + 0.001));
  const a = evaluateHours('Mo-Sa 08:00-22:00; Su 10:00-18:00', la, lo, WED_20);
  const b = evaluateHours('Mo-Sa 08:00-22:00; Su 10:00-18:00', la + 0.01, lo, WED_20);
  assert.deepEqual(a, b);
  b.open = false; // callers get copies, never the memoised object
  assert.equal(evaluateHours('Mo-Sa 08:00-22:00; Su 10:00-18:00', la, lo, WED_20).open, true);
  assert.equal(evaluateHours('Mo-Sa 08:00-22:00; Su 10:00-18:00', la, lo, new Date('2026-12-16T22:00:00Z')).open, false);
  assert.equal(evaluateHours('garbage!!', la, lo, WED_20).known, false);
  assert.equal(evaluateHours('garbage!!', la, lo, WED_20).known, false); // memoised failure
});

await test('toPlaces: maxDistance skips far elements before evaluating hours', () => {
  const all = toPlaces(overpassFixture(), { ...AMS, mode: 'alcohol', now: WED_20 });
  const near = toPlaces(overpassFixture(), { ...AMS, mode: 'alcohol', now: WED_20, maxDistance: 1000 });
  assert.ok(all.some((p) => p.name === 'Far drinks'));
  assert.ok(!near.some((p) => p.name === 'Far drinks'));
  assert.ok(near.every((p) => p.distance <= 1000));
  assert.deepEqual(near.map((p) => p.id), all.filter((p) => p.distance <= 1000).map((p) => p.id));
});

// ---- bars & clubs ------------------------------------------------------------
function nightFixture(o = AMS) {
  const p = (m) => offAt(o, m.n || 0, m.e || 0);
  return [
    { type: 'node', id: 501, ...p({ n: 100 }), tags: { amenity: 'pub', name: 'De Kroeg', opening_hours: 'Mo-Su 12:00-03:00' } },
    { type: 'node', id: 502, ...p({ n: 50 }), tags: { amenity: 'bar', name: 'Private bar', access: 'private', opening_hours: '24/7' } },
    { type: 'way', id: 503, center: p({ e: 300 }), tags: { amenity: 'bar', name: 'Cocktailbar', opening_hours: 'Tu-Su 17:00-03:00' } },
    { type: 'node', id: 504, ...p({ e: 400 }), tags: { amenity: 'biergarten', name: 'Biergarten', opening_hours: 'Apr-Sep 12:00-23:00' } },
    { type: 'node', id: 505, ...p({ n: -200 }), tags: { amenity: 'nightclub', name: 'Club Nacht', opening_hours: 'Fr-Sa 23:00-06:00' } },
    { type: 'node', id: 506, ...p({ n: -600 }), tags: { amenity: 'nightclub', name: 'Club Week', opening_hours: 'We-Su 22:00-05:00' } },
    { type: 'node', id: 507, ...p({ n: 30 }), tags: { shop: 'alcohol', name: 'Slijterij', opening_hours: '24/7' } },
    { type: 'node', id: 508, ...p({ n: 40 }), tags: { amenity: 'cafe', name: 'Cafe', opening_hours: '24/7' } },
    { type: 'node', id: 509, ...p({ n: 60 }), tags: { amenity: 'nightclub', name: 'Members only', access: 'private', opening_hours: '24/7' } },
  ];
}
// Sat 2026-12-19 02:00 Amsterdam
const SAT_02 = new Date('2026-12-19T01:00:00Z');

await test('bar mode (tiles): bars/pubs/biergartens only, no access=private, past-midnight hours', async () => {
  reset();
  tileServer = serveTiles([...overpassFixture(), ...nightFixture()]);
  const res = await findOpenPlaces({ ...AMS, mode: 'bar', now: SAT_02, spiritsOnly: true });
  assert.equal(res.source, 'tiles');
  assert.equal(calls.length, 0);
  assert.deepEqual(res.places.map((p) => p.name), ['De Kroeg', 'Cocktailbar']); // biergarten closed in Dec
  assert.deepEqual(res.places.map((p) => p.kind), ['Pub', 'Bar']);
  assert.equal(res.places[0].closesAt.toISOString(), '2026-12-19T02:00:00.000Z');
  // Wednesday 20:00: biergarten still closed (season), both bars open
  const wed = await findOpenPlaces({ ...AMS, mode: 'bar', now: WED_20 });
  assert.deepEqual(wed.places.map((p) => p.name), ['De Kroeg', 'Cocktailbar']);
  const summer = await findOpenPlaces({ ...AMS, mode: 'bar', now: new Date('2026-07-15T12:00:00Z') });
  assert.ok(summer.places.some((p) => p.kind === 'Beer garden'));
});

await test('club mode (tiles): nightclubs only; Saturday 02:00 open via Friday range', async () => {
  reset();
  tileServer = serveTiles([...overpassFixture(), ...nightFixture()]);
  const res = await findOpenPlaces({ ...AMS, mode: 'club', now: SAT_02 });
  assert.deepEqual(res.places.map((p) => p.name), ['Club Nacht', 'Club Week']);
  assert.ok(res.places.every((p) => p.kind === 'Nightclub'));
  // Tuesday 23:00: nothing open within 40 km
  const tue = await findOpenPlaces({ ...AMS, mode: 'club', now: new Date('2026-12-15T22:00:00Z') });
  assert.equal(tue.places.length, 0);
  assert.equal(tue.radiusUsed, 40000);
  assert.equal(calls.length, 0);
});

await test('bar / club modes (Overpass) in the UK; alcohol mode ignores bars', async () => {
  reset();
  responder = () => nightFixture(LDN);
  const bar = await findOpenPlaces({ ...LDN, mode: 'bar', now: SAT_02 });
  assert.equal(bar.country, 'UK');
  assert.equal(bar.source, 'overpass');
  assert.deepEqual(bar.places.map((p) => p.name), ['De Kroeg', 'Cocktailbar']);
  assert.ok(calls[0].query.includes('["amenity"~"^(bar|pub|biergarten)$"]'));
  const club = await findOpenPlaces({ ...LDN, mode: 'club', now: SAT_02 });
  assert.deepEqual(club.places.map((p) => p.name), ['Club Nacht', 'Club Week']);
  assert.ok(calls.at(-1).query.includes('["amenity"="nightclub"]'));
  const shops = await findOpenPlaces({ ...LDN, mode: 'alcohol', now: SAT_02 });
  assert.deepEqual(shops.places.map((p) => p.name), ['Slijterij']);
  responder = () => overpassFixture();
});

await test('tiles: extra (Overture) places are hours-unknown, source overture, in all four modes', async () => {
  const ov = (id, dN, tags) => ({ type: 'overture', id, ...off(dN, 0), tags: { ...tags, source: 'overture' } });
  const els = [
    ov('08f1', 100, { shop: 'alcohol', name: 'Ov Slijterij' }),
    ov('08f2', 110, { amenity: 'coffeeshop', name: 'Coffeeshop Ov' }),
    ov('08f3', 120, { amenity: 'pub', name: 'Ov Pub' }),
    ov('08f4', 130, { amenity: 'nightclub', name: 'Ov Club' }),
    { type: 'node', id: 9101, ...off(150, 0), tags: { shop: 'alcohol', name: 'OSM 24h', opening_hours: '24/7', source: 'survey' } },
  ];
  const places = toPlaces(els, { ...AMS, mode: 'alcohol', now: WED_20 });
  const p = places.find((x) => x.id === 'overture/08f1');
  assert.equal(p.source, 'overture');
  assert.equal(p.hoursKnown, false);
  assert.equal(p.open, false);
  assert.equal(places.find((x) => x.id === 'node/9101').source, 'osm'); // OSM source=* tag is not the data source
  for (const [mode, id] of [['cannabis', '08f2'], ['bar', '08f3'], ['club', '08f4']]) {
    const got = toPlaces(els, { ...AMS, mode, now: WED_20 }).map((x) => x.id);
    assert.deepEqual(got, [`overture/${id}`], mode);
  }
  // Via tiles + findOpenPlaces: OSM 24h (150 m) is primary; Overture place at 100 m is not < 1/3 of it.
  reset();
  tileServer = serveTiles(els);
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places.map((x) => x.id), ['node/9101', 'overture/08f1']);
  const ex = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, includeUnknown: false });
  assert.deepEqual(ex.places.map((x) => x.id), ['node/9101']);
});

await test('MODES exported', () => {
  assert.deepEqual(Object.keys(MODES), ['alcohol', 'cannabis', 'bar', 'club']);
  assert.deepEqual(Object.values(MODES).map((m) => m.label), ['Liquor store', 'Coffeeshop', 'Bar / pub', 'Club']);
  assert.deepEqual(MODES.bar.countries, ['NL', 'UK']);
  assert.deepEqual(MODES.club.countries, ['NL', 'UK']);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);

await test('open-ended "Mo-Su,PH 00:00+" does not hang and counts as open', async () => {
  const r = evaluateHours('Mo-Su,PH 00:00+', 53.48, -2.24, new Date('2026-12-14T19:30:00Z'));
  assert.equal(r.known, true); assert.equal(r.open, true); assert.equal(r.closesAt, null);
});
