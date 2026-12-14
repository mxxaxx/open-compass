// Run: node tests/data.test.mjs   (no network; fetch is faked)
// opening_hours evaluates in the device local time zone (as on the phone); pin it to NL.
process.env.TZ = "Europe/Amsterdam";
import assert from 'node:assert/strict';
import { haversine, bearing, formatDistance, pointInPolygon } from '../geo.js';
import {
  MODES, countryOf, ukStateOf, buildQuery, evaluateHours, findOpenPlaces, clearCache, RADII, sellsSpirits,
  nearNL, resetEndpoints, queryVariant, OVERPASS_ENDPOINTS,
} from '../data.js';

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
globalThis.fetch = async (url, opts) => {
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
const reset = () => { clearCache(); resetEndpoints(); calls = []; };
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
});

// ---- findOpenPlaces ----------------------------------------------------------
await test('alcohol: filters open, excludes alcohol=no/unknown/closed, sorted', async () => {
  reset();
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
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

await test('includeUnknown adds unknown-hours places (not alcohol=no)', async () => {
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, includeUnknown: true });
  const names = res.places.map((p) => p.name);
  assert.ok(names.includes('No hours') && names.includes('Broken'));
  assert.ok(!names.includes('Halal shop') && !names.includes('Gall & Gall'));
  assert.equal(res.places.find((p) => p.name === 'No hours').hoursKnown, false);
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
  assert.deepEqual(res.places.map((p) => p.name), ['Far drinks']);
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
  assert.equal(res.places.length, 3);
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
  assert.equal(res.places.length, 3);
  assert.equal(calls.length, 1);
});

await test('runtime-error remark -> next endpoint, not cached', async () => {
  reset();
  responder = (q, url) => (url === OVERPASS_ENDPOINTS[0]
    ? { elements: overpassFixture().slice(0, 1), remark: 'runtime error: Query timed out in "query" at line 3 after 26 seconds.' }
    : overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.places.length, 3);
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

await test('MODES exported', () => {
  assert.deepEqual(Object.keys(MODES), ['alcohol', 'cannabis']);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
