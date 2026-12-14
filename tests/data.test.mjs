// Run: node tests/data.test.mjs   (no network; fetch is faked)
// opening_hours evaluates in the device local time zone (as on the phone); pin it to NL.
process.env.TZ = "Europe/Amsterdam";
import assert from 'node:assert/strict';
import { haversine, bearing, formatDistance } from '../geo.js';
import {
  MODES, countryOf, ukStateOf, buildQuery, evaluateHours, findOpenPlaces, clearCache, RADII, sellsSpirits,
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
globalThis.fetch = async (url, opts) => {
  const query = decodeURIComponent(opts.body.replace(/^data=/, ''));
  calls.push({ url, query });
  const r = responder(query, url);
  if (r instanceof Error) throw r;
  if (typeof r === 'number') return { ok: false, status: r, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({ version: 0.6, elements: r }) };
};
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
  // PH outside NL/UK cannot be evaluated -> unknown, no throw
  assert.equal(evaluateHours('Mo-Fr 09:00-18:00; PH off', 48.85, 2.35, WED_20).known, false);
});

// ---- query -----------------------------------------------------------------
await test('buildQuery shape', () => {
  const q = buildQuery('alcohol', 52.3731, 4.8926, 1500);
  assert.match(q, /^\[out:json\]\[timeout:25\];/);
  for (const t of ['node', 'way', 'relation']) assert.ok(q.includes(`${t}["shop"~"^(alcohol|wine|beverages|supermarket|convenience)$"]["alcohol"!="no"](around:1500,52.373100,4.892600);`));
  assert.match(q, /out center tags;$/);
  const c = buildQuery('cannabis', 52.3731, 4.8926, 5000);
  assert.equal((c.match(/around:5000/g) || []).length, 9);
});

// ---- findOpenPlaces ----------------------------------------------------------
await test('alcohol: filters open, excludes alcohol=no/unknown/closed, sorted', async () => {
  clearCache(); calls = [];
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
  clearCache(); calls = [];
  await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  await findOpenPlaces({ lat: AMS.lat + 0.0001, lon: AMS.lon, mode: 'alcohol', now: WED_20 });
  assert.equal(calls.length, 1);
  await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 }); // different mode
  assert.equal(calls.length, 2);
});

await test('radius expansion until an open place is found', async () => {
  clearCache(); calls = [];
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
  clearCache(); calls = [];
  responder = () => [];
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.deepEqual(res.places, []);
  assert.deepEqual(calls.map((c) => radiusOf(c.query)), RADII);
  assert.equal(res.radiusUsed, 40000);
});

await test('cannabis mode: coffeeshops only; UK short-circuits', async () => {
  clearCache(); calls = [];
  responder = () => overpassFixture();
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(res.places.map((p) => p.name), ['The Bulldog', 'Coffeeshop Smokey']);
  assert.ok(res.places.every((p) => p.kind === 'Coffeeshop'));
  const uk = await findOpenPlaces({ lat: 51.5, lon: -0.12, mode: 'cannabis', now: WED_20 });
  assert.deepEqual(uk, { places: [], radiusUsed: 0, country: 'UK' });
  assert.equal(calls.length, 1);
});

await test('endpoint fallback on HTTP 429 / network error', async () => {
  clearCache(); calls = [];
  let n = 0;
  responder = () => (++n === 1 ? 429 : n === 2 ? new TypeError('network') : overpassFixture());
  const res = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(res.places.length, 3);
  assert.equal(new Set(calls.map((c) => c.url)).size, 3);
});

await test('all endpoints fail -> friendly error', async () => {
  clearCache(); calls = [];
  responder = () => 504;
  await assert.rejects(findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 }), /Couldn't reach the map data server/);
  assert.equal(calls.length, 3);
});

await test('abort signal respected', async () => {
  clearCache(); calls = [];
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
  assert.equal(sellsSpirits({ shop: 'wine' }, 'UK'), true);
  assert.equal(sellsSpirits({ shop: 'alcohol', 'drink:spirits': 'no' }, 'NL'), false);
  assert.equal(sellsSpirits({ shop: 'convenience', 'drink:spirits': 'no' }, 'UK'), false);
});

await test('spiritsOnly NL: supermarkets/wine excluded, slijterij kept; cache shared', async () => {
  clearCache(); calls = [];
  const open = 'Mo-Su 08:00-24:00';
  responder = () => [
    { type: 'node', id: 101, ...off(100, 0), tags: { shop: 'supermarket', name: 'AH', opening_hours: open } },
    { type: 'node', id: 102, ...off(200, 0), tags: { shop: 'convenience', name: 'Spar', opening_hours: open } },
    { type: 'node', id: 103, ...off(300, 0), tags: { shop: 'alcohol', name: 'Gall & Gall', opening_hours: open } },
    { type: 'node', id: 104, ...off(400, 0), tags: { shop: 'wine', name: 'Wijnhuis', opening_hours: open } },
    { type: 'node', id: 105, ...off(500, 0), tags: { shop: 'beverages', 'drink:spirits': 'yes', name: 'Drankenhandel', opening_hours: open } },
    { type: 'node', id: 106, ...off(600, 0), tags: { shop: 'alcohol', 'drink:spirits': 'no', name: 'Bierwinkel', opening_hours: open } },
  ];
  const all = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(all.places.length, 6);
  const sp = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.deepEqual(sp.places.map((p) => p.name), ['Gall & Gall', 'Drankenhandel']);
  assert.equal(sp.places[0].kind, 'Slijterij');
  assert.equal(calls.length, 1); // cache reused between spiritsOnly false/true
  const again = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(again.places.length, 6);
  assert.equal(calls.length, 1);
});

await test('spiritsOnly UK: supermarket/convenience/wine kept, drink:spirits=no excluded', async () => {
  clearCache(); calls = [];
  responder = () => [
    { type: 'node', id: 201, ...offAt(LDN, 100, 0), tags: { shop: 'supermarket', name: 'Tesco', opening_hours: '24/7' } },
    { type: 'node', id: 202, ...offAt(LDN, 200, 0), tags: { shop: 'convenience', name: 'Costcutter', opening_hours: '24/7' } },
    { type: 'node', id: 203, ...offAt(LDN, 300, 0), tags: { shop: 'wine', name: 'Majestic', opening_hours: '24/7' } },
    { type: 'node', id: 204, ...offAt(LDN, 400, 0), tags: { shop: 'convenience', 'drink:spirits': 'no', name: 'Beer only', opening_hours: '24/7' } },
  ];
  const res = await findOpenPlaces({ ...LDN, mode: 'alcohol', now: WED_20, spiritsOnly: true });
  assert.equal(res.country, 'UK');
  assert.deepEqual(res.places.map((p) => p.name), ['Tesco', 'Costcutter', 'Majestic']);
});

await test('spiritsOnly: radius expands past nearby NL supermarkets', async () => {
  clearCache(); calls = [];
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
  // Without the flag the 1500 m result (cached) is used.
  const plain = await findOpenPlaces({ ...AMS, mode: 'alcohol', now: WED_20 });
  assert.equal(plain.radiusUsed, 1500);
  assert.equal(calls.length, 2);
});

await test('spiritsOnly ignored in cannabis mode', async () => {
  clearCache(); calls = [];
  responder = () => overpassFixture();
  const res = await findOpenPlaces({ ...AMS, mode: 'cannabis', now: WED_20, spiritsOnly: true });
  assert.deepEqual(res.places.map((p) => p.name), ['The Bulldog', 'Coffeeshop Smokey']);
});

await test('MODES exported', () => {
  assert.deepEqual(Object.keys(MODES), ['alcohol', 'cannabis']);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
