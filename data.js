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

// Cigarettes mode. NL: tobacco shops only (supermarkets may not sell tobacco since 2024,
// vending machines are banned since 2022): shop=tobacco, newsagents (Primera, Cigo) and the
// AKO/Primera chains whatever their shop tag. UK: also convenience stores, supermarkets,
// kiosks, off-licences and petrol stations (no vending machines since 2011). Germany: also
// cigarette vending machines (Zigarettenautomaten). tobacco=no always excludes.
const TOBACCO_YES_RE = /^(yes|only|retail)$/;
const CIG_SHOPS = ['newsagent', 'kiosk', 'convenience', 'supermarket', 'alcohol'];
const CIG_BRANDS = ['primera', 'ako'];
const CIG_VENDING_RE = /(^|;)\s*(cigarettes|tobacco)\s*(;|$)/;
// Chains known not to sell tobacco (brand or name, lower case), per country.
const CIG_NO_BRANDS = {
  UK: ['lidl', 'marks & spencer', 'm&s', 'm&s food', 'm&s simply food', 'marks and spencer'],
};
const F_CIG_NO = '["tobacco"!="no"]';
const F_CIG_NL = [
  `["shop"="tobacco"]${F_CIG_NO}`,
  '["shop"]["tobacco"~"^(yes|only|retail)$"]',
  `["shop"="newsagent"]${F_CIG_NO}`,
  `["shop"]["brand"~"^(primera|ako)$",i]${F_CIG_NO}`,
];
const F_CIG_ALL = [
  ...F_CIG_NL,
  `["shop"~"^(${CIG_SHOPS.join('|')})$"]${F_CIG_NO}`,
  `["amenity"="fuel"]${F_CIG_NO}`,
  `["amenity"="vending_machine"]["vending"~"(cigarettes|tobacco)"]${F_CIG_NO}`,
];

// Each filter is an Overpass tag-filter string applied with `nwr` (node, way, relation).
// `filters` is the default (broad) set; see alcoholFilters() for the variants.
export const MODES = {
  alcohol: {
    id: 'alcohol',
    label: 'Liquor store',
    countries: ['NL', 'UK', 'DE'],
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
    countries: ['NL', 'UK', 'DE'],
    filters: [F_BARS],
  },
  club: {
    id: 'club',
    label: 'Club',
    countries: ['NL', 'UK', 'DE'],
    filters: [F_CLUBS],
  },
  cigarettes: {
    id: 'cigarettes',
    label: 'Cigarettes',
    countries: ['NL', 'UK', 'DE'],
    filters: F_CIG_ALL,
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

// Rough outline of Germany incl. North/Baltic Sea islands, [lon, lat]. The western edge follows
// NL_POLY's eastern edge (countryOf() checks NL first), then Belgium, Luxembourg, France (Rhine),
// Switzerland, Austria, Czechia, Poland (Oder/Neisse) and Denmark.
export const DE_POLY = [
  [6.01, 50.75], [6.07, 50.85], [6.08, 50.92], [5.87, 51.05], [6.08, 51.15], [6.17, 51.18], [6.07, 51.24],
  [6.22, 51.36], [6.21, 51.51], [5.95, 51.73], [6.03, 51.83], [6.40, 51.83], [6.83, 51.97], [6.72, 52.12],
  [7.07, 52.23], [7.03, 52.63], [7.08, 52.85], [7.23, 53.18], [7.20, 53.35], [6.55, 53.65], [7.70, 54.25],
  [8.00, 54.95], [8.30, 55.10], [8.66, 54.91], [9.43, 54.82], [9.90, 54.84], [10.30, 54.55], [11.30, 54.65],
  [12.40, 54.55], [13.40, 54.75], [14.30, 54.20], [14.22, 53.93], [14.40, 53.25], [14.13, 52.85], [14.60, 52.58],
  [14.56, 52.30], [14.72, 52.05], [14.73, 51.55], [15.03, 51.28], [14.995, 51.15], [14.90, 50.95], [14.82, 50.87], [14.60, 50.98],
  [14.35, 51.05], [14.25, 50.90], [13.90, 50.79], [13.55, 50.71], [13.20, 50.50], [12.95, 50.42], [12.50, 50.40],
  [12.20, 50.32], [12.10, 50.25], [12.26, 50.06], [12.50, 49.98], [12.45, 49.75], [12.65, 49.43], [13.00, 49.30],
  [13.40, 49.05], [13.84, 48.77], [13.73, 48.52], [13.45, 48.56], [13.00, 48.27], [12.82, 48.15], [12.85, 48.00],
  [13.01, 47.85], [13.08, 47.68], [13.00, 47.47], [12.80, 47.55], [12.50, 47.65], [12.18, 47.62], [11.60, 47.58],
  [11.20, 47.40], [10.90, 47.48], [10.45, 47.55], [10.18, 47.27], [9.97, 47.55], [9.76, 47.58], [9.71, 47.535],
  [9.50, 47.50], [9.25, 47.64], [9.17, 47.652], [9.00, 47.68], [8.85, 47.70], [8.70, 47.78], [8.50, 47.65], [8.23, 47.62], [7.95, 47.56], [7.70, 47.57],
  [7.60, 47.58], [7.52, 47.70], [7.56, 48.00], [7.68, 48.30], [7.79, 48.57], [7.97, 48.75], [8.23, 48.97],
  [7.95, 49.05], [7.60, 49.08], [7.35, 49.17], [7.05, 49.12], [6.95, 49.20], [6.73, 49.17], [6.55, 49.40],
  [6.36, 49.47], [6.50, 49.72], [6.40, 49.82], [6.18, 49.93], [6.13, 50.13], [6.40, 50.33], [6.33, 50.47],
  [6.19, 50.52], [6.27, 50.62], [6.12, 50.72],
];

/** Inside DE_POLY's bounding box (cheap pre-check). */
function nearDE(lat, lon) {
  return lat >= 47.2 && lat <= 55.15 && lon >= 5.8 && lon <= 15.1;
}

// German states (Bundesländer, as the opening_hours library names them) for public holidays,
// which differ per state (e.g. Fronleichnam, Reformationstag, Allerheiligen). City states use
// rough polygons; every other point gets the state of the nearest reference town (flat
// [lat, lon, lat, lon, ...] lists). Near state borders this can be off by a few km.
const DE_CITY_STATES = [
  ['Berlin', [[13.09, 52.42], [13.12, 52.58], [13.30, 52.66], [13.50, 52.67], [13.64, 52.55], [13.76, 52.44],
    [13.63, 52.34], [13.40, 52.37], [13.24, 52.39]]],
  ['Hamburg', [[9.73, 53.56], [9.77, 53.45], [9.93, 53.40], [10.10, 53.42], [10.33, 53.45], [10.20, 53.53],
    [10.17, 53.62], [10.07, 53.69], [9.97, 53.67], [9.87, 53.62], [9.80, 53.60]]],
  ['Bremen', [[8.48, 53.20], [8.62, 53.22], [8.75, 53.17], [8.90, 53.13], [8.99, 53.08], [8.95, 53.03],
    [8.75, 53.01], [8.70, 53.05], [8.67, 53.10], [8.55, 53.13]]],
  ['Bremen', [[8.48, 53.48], [8.65, 53.48], [8.65, 53.61], [8.48, 53.61]]], // Bremerhaven
];
const DE_STATE_TOWNS = {
  'Schleswig-Holstein': [54.18, 7.89, 54.32, 10.13, 54.78, 9.43, 53.87, 10.69, 54.48, 9.05, 54.07, 9.98, 54.19, 9.09, 53.92, 9.52,
    54.45, 11.15, 54.9, 8.3, 53.94, 10.31, 53.70, 10.76, 53.70, 9.99, 53.66, 9.80, 54.51, 9.56, 54.31, 10.62, 53.49, 10.6],
  'Niedersachsen': [52.37, 9.73, 52.27, 10.52, 53.14, 8.21, 52.28, 8.05, 51.54, 9.93, 53.25, 10.41, 52.42, 10.79,
    53.37, 7.21, 53.53, 8.11, 53.86, 8.69, 53.6, 9.48, 52.62, 10.08, 52.52, 7.32, 52.69, 7.29, 52.43, 7.07, 52.15, 9.95,
    51.91, 10.43, 52.97, 10.56, 52.97, 11.15, 52.64, 9.21, 52.92, 9.23, 52.61, 8.37, 51.83, 9.45, 53.11, 9.4, 53.23, 7.45,
    53.47, 7.48, 52.73, 8.29, 52.85, 8.05, 53.47, 9.69, 53.36, 10.21, 52.48, 10.55, 52.23, 11.01, 51.7, 10.0, 51.73, 10.25,
    53.05, 8.63, 53.3, 8.47, 53.42, 8.95, 53.7, 7.15],
  'Nordrhein-Westfalen': [50.94, 6.96, 51.23, 6.78, 51.51, 7.47, 51.46, 7.01, 51.96, 7.63, 52.02, 8.53, 50.78, 6.08,
    50.73, 7.1, 50.87, 8.02, 51.72, 8.75, 51.79, 6.14, 51.66, 6.62, 52.21, 7.02, 52.28, 7.44, 52.29, 8.92, 51.77, 9.38,
    51.4, 8.06, 51.39, 8.57, 51.03, 7.85, 50.66, 6.79, 50.53, 6.47, 51.03, 7.56, 51.26, 7.15, 51.19, 6.44, 51.06, 6.1,
    51.05, 8.39, 51.67, 8.35, 51.94, 8.88, 51.49, 9.14, 52.3, 8.62, 52.28, 7.72, 51.84, 6.61, 50.8, 7.2, 50.38, 6.4],
  'Hessen': [50.11, 8.68, 50.08, 8.24, 51.31, 9.48, 49.87, 8.65, 50.58, 8.68, 50.55, 9.68, 50.81, 8.77, 50.39, 8.07,
    50.87, 9.71, 51.27, 8.87, 51.19, 10.05, 49.64, 8.64, 49.66, 8.99, 50.13, 8.92, 50.2, 9.19, 50.35, 9.52, 50.23, 8.62,
    50.56, 8.5, 50.74, 8.29, 50.75, 9.27, 51.34, 9.86, 51.38, 9.02, 49.98, 7.93, 49.6, 8.47, 50.42, 9.95, 50.62, 10.0],
  'Rheinland-Pfalz': [50.0, 8.27, 50.36, 7.59, 49.75, 6.64, 49.44, 7.77, 49.48, 8.44, 49.2, 8.12, 49.2, 7.6, 49.97, 6.53,
    50.21, 6.42, 50.2, 6.83, 50.33, 7.22, 49.84, 7.87, 49.71, 7.31, 50.69, 7.65, 50.44, 7.83, 50.43, 7.46, 49.63, 8.36,
    49.32, 8.43, 49.25, 7.36, 50.54, 7.1, 50.15, 7.17, 49.97, 7.9, 49.75, 8.12, 49.54, 7.4, 49.22, 8.37, 49.98, 7.52,
    49.06, 7.9, 49.6, 6.85],
  'Saarland': [49.23, 7.0, 49.31, 6.75, 49.35, 7.18, 49.44, 6.64, 49.47, 7.17, 49.32, 7.34, 49.17, 7.1],
  'Baden-Württemberg': [48.78, 9.18, 49.01, 8.4, 49.49, 8.47, 47.99, 7.85, 48.4, 9.99, 49.4, 8.69, 47.66, 9.18,
    47.65, 9.48, 47.78, 9.61, 48.52, 9.06, 49.14, 9.22, 48.89, 8.7, 48.47, 7.94, 47.61, 7.66, 47.62, 8.21, 48.06, 8.46,
    48.09, 9.22, 48.84, 10.09, 49.11, 9.74, 49.13, 10.07, 49.76, 9.52, 49.35, 9.15, 49.49, 9.77, 49.62, 9.66, 49.52, 9.32,
    48.68, 10.15, 48.1, 9.79, 47.83, 10.02, 48.76, 8.24, 48.46, 8.41, 48.17, 8.63, 47.98, 8.82, 47.76, 8.84, 49.12, 8.6,
    47.69, 9.83, 48.3, 7.9, 47.8, 7.6],
  'Bayern': [48.14, 11.58, 49.45, 11.08, 48.37, 10.9, 49.01, 12.1, 49.79, 9.95, 48.57, 13.43, 48.76, 11.43, 49.89, 10.89,
    49.94, 11.58, 50.31, 11.92, 50.26, 10.96, 49.97, 9.15, 50.05, 10.23, 50.2, 10.08, 50.32, 10.22, 47.73, 10.31,
    47.55, 9.68, 47.98, 10.18, 48.39, 10.01, 47.86, 12.12, 47.87, 12.64, 47.49, 11.1, 48.54, 12.15, 48.88, 12.57,
    48.84, 12.96, 49.68, 12.16, 49.44, 11.86, 49.22, 12.67, 49.3, 10.57, 49.07, 10.32, 48.85, 10.49, 48.72, 10.78,
    49.7, 9.26, 50.24, 11.33, 50.0, 12.08, 48.81, 13.55, 47.63, 13.0, 48.17, 12.83, 48.23, 12.68, 47.57, 10.7,
    49.38, 10.18, 50.08, 9.75, 50.4, 10.4],
  'Sachsen': [51.05, 13.74, 51.34, 12.37, 50.83, 12.92, 50.72, 12.49, 50.5, 12.14, 51.15, 14.99, 51.18, 14.42,
    51.44, 14.24, 50.9, 14.81, 50.96, 13.94, 50.92, 13.34, 50.58, 13.0, 51.56, 13.0, 51.31, 13.29, 51.12, 13.12,
    51.5, 14.64, 51.53, 12.34, 51.24, 12.73, 50.59, 12.7, 50.41, 12.17, 51.16, 13.47, 51.27, 14.1, 51.12, 12.5],
  'Sachsen-Anhalt': [52.13, 11.62, 51.48, 11.97, 51.83, 12.24, 52.6, 11.86, 52.85, 11.15, 51.87, 12.65, 51.9, 11.05,
    51.84, 10.79, 51.79, 11.74, 51.15, 11.81, 51.05, 12.14, 51.47, 11.3, 51.53, 11.55, 51.62, 12.33, 52.29, 11.41,
    52.41, 12.16, 52.79, 11.76, 52.53, 11.4, 51.75, 11.97, 51.79, 11.15, 51.79, 13.0, 51.2, 11.97, 52.82, 12.07,
    52.03, 11.22, 52.27, 11.86, 51.97, 12.08],
  'Thüringen': [50.98, 11.03, 50.93, 11.59, 50.88, 12.08, 50.98, 11.33, 50.95, 10.7, 50.98, 10.32, 50.61, 10.69,
    51.5, 10.79, 51.21, 10.45, 50.65, 11.36, 50.36, 11.17, 50.57, 10.42, 50.99, 12.43, 51.38, 10.14, 50.66, 12.2,
    50.58, 11.81, 50.43, 10.73, 50.81, 10.23, 51.37, 10.87, 51.37, 11.29, 50.69, 11.6, 50.45, 11.64, 51.02, 11.51,
    50.83, 10.95],
  'Brandenburg': [52.4, 13.06, 51.76, 14.33, 52.35, 14.55, 52.41, 12.55, 52.83, 13.82, 52.92, 12.8, 53.32, 13.86,
    53.0, 11.75, 53.07, 11.86, 53.06, 14.28, 52.75, 13.24, 52.3, 13.63, 52.09, 13.17, 51.99, 13.07, 51.69, 13.23,
    51.63, 13.71, 51.53, 14.0, 51.95, 14.72, 51.94, 13.89, 52.17, 14.25, 52.6, 12.34, 52.94, 12.4, 53.12, 13.5,
    52.58, 13.88, 52.14, 12.59, 51.46, 13.52, 53.16, 12.48, 53.15, 12.17, 53.02, 14.0, 52.22, 13.45, 52.36, 14.06,
    51.73, 14.64, 51.57, 14.37],
  'Mecklenburg-Vorpommern': [53.63, 11.41, 54.09, 12.1, 54.31, 13.09, 54.09, 13.38, 53.56, 13.26, 53.89, 11.47,
    53.79, 12.17, 53.52, 12.68, 53.36, 13.06, 53.51, 13.99, 53.86, 13.69, 53.33, 11.5, 53.43, 11.85, 53.43, 11.19,
    53.38, 10.72, 54.42, 13.43, 54.05, 13.78, 53.74, 14.04, 53.9, 13.04, 53.77, 12.57, 53.86, 11.19, 53.48, 12.42,
    53.46, 12.26, 54.24, 12.43, 53.51, 13.74, 53.95, 14.1, 53.7, 11.12],
};
const DE_STATE_LIST = Object.entries(DE_STATE_TOWNS);
const deStateMemo = new Map(); // rounded position -> state

/** Very rough German state (opening_hours needs it for state public holidays). */
export function deStateOf(lat, lon) {
  for (const [state, poly] of DE_CITY_STATES) {
    if (pointInPolygon(lat, lon, poly)) return state;
  }
  // 0.02° (~2 km) grid: lookups are per place per search, mostly in few cells.
  const key = `${Math.round(lat * 50)},${Math.round(lon * 50)}`;
  let best = deStateMemo.get(key);
  if (best) return best;
  // Evaluated at the cell centre, so a position's state doesn't depend on lookup order.
  const cLat = Math.round(lat * 50) / 50;
  const cLon = Math.round(lon * 50) / 50;
  const k = Math.cos((cLat * Math.PI) / 180) ** 2;
  let bestD = Infinity;
  for (const [state, pts] of DE_STATE_LIST) {
    for (let i = 0; i < pts.length; i += 2) {
      const dLat = pts[i] - cLat;
      const dLon = pts[i + 1] - cLon;
      const d = dLat * dLat + k * dLon * dLon;
      if (d < bestD) { bestD = d; best = state; }
    }
  }
  if (deStateMemo.size >= 2000) deStateMemo.clear();
  deStateMemo.set(key, best);
  return best;
}

/** Island of Ireland outside Northern Ireland (rough). */
function inRepublicOfIreland(lat, lon) {
  return lon < -5.4 && lat > 51.3 && lat < 55.4 && !(lat > 54.05 && lon >= -8.2);
}

/** Northern French coast that falls inside the UK box. */
function inFranceNearUK(lat, lon) {
  return (lon > 0 && lat < 50.7) || (lon > 1.45 && lat < 51.0);
}

/** Rough country detection: NL polygon, then a UK box minus Ireland/France, then the DE polygon. */
export function countryOf(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (nearNL(lat, lon) && pointInPolygon(lat, lon, NL_POLY)) {
    // Borkum (DE) lies inside NL_POLY's Ems estuary corner, east of Rottumeroog.
    return lat > 53.53 && lon > 6.62 ? 'DE' : 'NL';
  }
  if (lat >= 49.8 && lat <= 60.9 && lon >= -8.7 && lon <= 1.8) {
    if (inRepublicOfIreland(lat, lon) || inFranceNearUK(lat, lon)) return null;
    return 'UK';
  }
  if (nearDE(lat, lon) && pointInPolygon(lat, lon, DE_POLY)) return 'DE';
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
 * 'uk' (UK and Germany: adds newsagents/kiosks/delis tagged with drink:*, e.g. off-licence
 * newsagents and German Kioske/Spätis), or 'base'.
 */
export function queryVariant(mode, country, spiritsOnly = false) {
  if (mode === 'cigarettes') return country === 'NL' ? 'nl' : 'base';
  if (mode !== 'alcohol') return 'base';
  if (country === 'NL' && spiritsOnly) return 'nl-spirits';
  if (country === 'UK' || country === 'DE') return 'uk';
  return 'base';
}

function filtersFor(mode, radius, variant) {
  if (mode === 'cigarettes') return variant === 'nl' ? F_CIG_NL : F_CIG_ALL;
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

function fetchElements(mode, variant, lat, lon, radius, signal) {
  return queryOverpass(cacheKey(mode, variant, lat, lon, radius), buildQuery(mode, lat, lon, radius, { variant }), signal);
}

/**
 * Overpass QL for `boxes` ([s, w, n, e] each) with the (mode, variant) filters of a < 40 km
 * query — the tile filter mirror (matchesQuery), so results stand in for missing tiles.
 */
function buildBoxQuery(mode, variant, boxes) {
  const parts = [];
  for (const f of filtersFor(mode, 0, variant)) for (const b of boxes) parts.push(`  nwr${f}(${b.join(',')});`);
  return `[out:json][timeout:25];\n(\n${parts.join('\n')}\n);\nout center tags qt;`;
}

/** POST `query` (cached under `key`), trying endpoints one at a time — never in parallel. */
async function queryOverpass(key, query, signal) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_TTL_MS) return hit.elements;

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
  if (mode === 'cigarettes') return isCigaretteCandidate(t, variant === 'nl');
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
    const meta = {
      generated: typeof m.generated === 'string' ? m.generated : null,
      tileSize: size,
      tiles: new Set(m.tiles.map(String)),
      modeTiles: modeTilesOf(m.modes),
    };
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

/**
 * meta.json `modes` (TILES.md "Per-mode tiles"): { mode: [keys] } of tiles/<mode>/<key>.json,
 * which hold only that mode's elements. Absent (older tile builds) -> null: all-mode tiles.
 */
function modeTilesOf(modes) {
  if (!modes || typeof modes !== 'object') return null;
  const out = new Map();
  for (const mode of Object.keys(MODES)) {
    if (Array.isArray(modes[mode])) out.set(mode, new Set(modes[mode].map(String)));
  }
  return out;
}

/** Tile keys listed for `mode` (its per-mode tiles if meta advertises them, else all-mode). */
function listedKeys(meta, mode) {
  return (mode && meta.modeTiles?.get(mode)) || meta.tiles;
}

/** Memoised per meta generation and `path`; failures are not memoised (retried later). */
function memoTile(meta, path, load) {
  const id = `${meta.generated}|${path}`;
  let p = tileMemo.get(id);
  if (!p) {
    p = load();
    tileMemo.set(id, p);
    p.catch(() => { if (tileMemo.get(id) === p) tileMemo.delete(id); });
  }
  return p;
}

/** `path` like '209_19' (all-mode tile) or 'club/209_19' (per-mode tile). */
async function fetchTile(path) {
  const j = await getJson(new URL(`./tiles/${path}.json`, import.meta.url).href);
  if (!j || !Array.isArray(j.elements)) throw new TileError(`bad tile ${path}`);
  return j.elements;
}

/**
 * Elements of tile `key` for `mode`: the small per-mode tile when meta lists one, else the
 * all-mode tile — also when the per-mode file can't be loaded (e.g. a deploy that copied
 * meta.json but not the per-mode files), since every element there is in the all-mode tile.
 */
function loadTile(meta, key, mode) {
  const allMode = () => memoTile(meta, key, () => fetchTile(key));
  if (!mode || !meta.modeTiles?.get(mode)?.has(key)) return allMode();
  return memoTile(meta, `${mode}/${key}`, () => fetchTile(`${mode}/${key}`).catch((err) => {
    if (!(err instanceof TileError) || !meta.tiles.has(key)) throw err;
    return allMode();
  }));
}

/** Tile keys (listed in meta) whose cells intersect the bbox of a circle of `radius` m. */
export function tileKeysFor(lat, lon, radius, tileSize = 0.25, listed = null) {
  const [dLat, dLon] = circleBox(lat, radius);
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

/** Circle bbox half-sizes in degrees (as tileKeysFor). */
function circleBox(lat, radius) {
  const dLat = radius / 111320;
  const maxAbsLat = Math.min(89.9, Math.abs(lat) + dLat);
  return [dLat, Math.min(180, radius / (111320 * Math.cos((maxAbsLat * Math.PI) / 180)))];
}

/**
 * tileKeysFor, minus the bbox-corner cells the circle doesn't reach (their elements would all
 * fail the haversine test), nearest first so the tiles that matter most start downloading first.
 */
function nearTileKeys(meta, mode, lat, lon, radius) {
  const ts = meta.tileSize;
  const out = [];
  for (const k of tileKeysFor(lat, lon, radius, ts, listedKeys(meta, mode))) {
    const i = k.indexOf('_');
    const y = Number(k.slice(0, i)) * ts;
    const x = Number(k.slice(i + 1)) * ts;
    // Distance to the cell's closest point (clamped lat/lon); padded, so never too strict.
    const d = haversine(lat, lon, Math.min(Math.max(lat, y), y + ts), Math.min(Math.max(lon, x), x + ts));
    if (d <= radius * 1.01 + 50) out.push([d, k]);
  }
  return out.sort((a, b) => a[0] - b[0]).map((e) => e[1]);
}

/**
 * Stand-in for tiles that failed to load: their cells' elements from one Overpass bbox query
 * (cached), keeping exactly those a tile of those cells would hold. The first radius step asks
 * only for the part of the cells inside the circle's bbox (small, fast); wider steps ask for
 * whole cells, so the remaining steps (and nearby searches) reuse that one answer.
 */
async function overpassCells(meta, mode, variant, keys, lat, lon, radius, signal) {
  const ts = meta.tileSize;
  const whole = radius > RADII[0];
  const [dLat, dLon] = whole ? [90, 180] : circleBox(lat, radius);
  const pad = 1e-4; // tile coordinates are rounded to 5 decimals; the key filter below is exact
  const r5 = (v, f) => f(v * 1e5) / 1e5;
  const boxes = keys.map((k) => {
    const i = k.indexOf('_');
    const y = Number(k.slice(0, i)) * ts;
    const x = Number(k.slice(i + 1)) * ts;
    return [
      r5(Math.max(y, lat - dLat) - pad, Math.floor), r5(Math.max(x, lon - dLon) - pad, Math.floor),
      r5(Math.min(y + ts, lat + dLat) + pad, Math.ceil), r5(Math.min(x + ts, lon + dLon) + pad, Math.ceil),
    ];
  });
  const want = new Set(keys);
  const cellOf = (el) => {
    const c = el && coordsOf(el);
    if (!c) return null;
    return `${Math.floor(Math.round(c[0] * 1e5) / 1e5 / ts)}_${Math.floor(Math.round(c[1] * 1e5) / 1e5 / ts)}`;
  };
  if (!whole) {
    const els = await queryOverpass(`box|${mode}|${variant}|${boxes.join('|')}`, buildBoxQuery(mode, variant, boxes), signal);
    return els.filter((el) => want.has(cellOf(el)));
  }
  // Whole cells: cached per cell; the missing ones in one request.
  const id = (k) => `cell|${meta.generated}|${mode}|${variant}|${ts}|${k}`;
  const fresh = (k) => { const h = cache.get(id(k)); return h && Date.now() - h.time < CACHE_TTL_MS; };
  const missing = keys.filter((k) => !fresh(k));
  let by = null;
  if (missing.length) {
    const mb = missing.map((k) => boxes[keys.indexOf(k)]);
    const els = await queryOverpass(`box|${mode}|${variant}|${mb.join('|')}`, buildBoxQuery(mode, variant, mb), signal);
    by = new Map(missing.map((k) => [k, []]));
    for (const el of els) by.get(cellOf(el))?.push(el);
    for (const [k, v] of by) cache.set(id(k), { time: Date.now(), elements: v });
    while (cache.size > 40) cache.delete(cache.keys().next().value);
  }
  return keys.flatMap((k) => (missing.includes(k) ? by.get(k) : cache.get(id(k)).elements));
}

/**
 * `dead`: keys whose tile failed earlier in this search — not retried (a tile that timed out
 * would stall every radius step), straight to Overpass instead.
 */
async function tileElements(meta, mode, variant, lat, lon, radius, signal, dead = new Set()) {
  const keys = nearTileKeys(meta, mode, lat, lon, radius);
  const live = keys.filter((k) => !dead.has(k));
  const settled = await withSignal(Promise.allSettled(live.map((k) => loadTile(meta, k, mode))), signal);
  const tiles = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') tiles.push(r.value);
    else if (r.reason instanceof TileError) dead.add(live[i]);
    else throw r.reason;
  });
  // Only the failed tiles' area from Overpass (the rest, and wider radius steps, stay on tiles).
  const failed = keys.filter((k) => dead.has(k));
  if (failed.length) tiles.push(await overpassCells(meta, mode, variant, failed, lat, lon, radius, signal));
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
 * still running: loads meta.json and the `mode`'s tiles of the first search radius, and the
 * opening-hours library. Never throws; findOpenPlaces reuses the in-flight promises.
 * Without a known mode only meta.json is warmed: with per-mode tiles, the all-mode tiles
 * would be the wrong (much larger) download.
 */
export function prefetch(lat, lon, mode) {
  loadHoursLib().catch(() => {});
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  loadMeta().then((meta) => {
    if (!MODES[mode] && meta.modeTiles) return;
    const m = MODES[mode] ? mode : null;
    for (const k of nearTileKeys(meta, m, lat, lon, RADII[0])) loadTile(meta, k, m).catch(() => {});
  }, () => {});
}

// ---------------------------------------------------------------- opening hours

/** Outside NL/UK/DE (border areas): best guess so PH rules evaluate instead of throwing. */
function borderCountryCode(lat, lon) {
  return lon < -5.4 && lat < 55.4 ? 'ie' : lat < 51.5 && lon < 6.0 ? 'be' : 'de';
}

function nominatimFor(lat, lon, country) {
  const nom = { lat: String(lat), lon: String(lon), address: {} };
  if (country === 'NL') nom.address = { country_code: 'nl', state: '' };
  else if (country === 'UK') nom.address = { country_code: 'gb', state: ukStateOf(lat, lon) };
  else if (country === 'DE') nom.address = { country_code: 'de', state: deStateOf(lat, lon) };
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
  else if (country === 'DE') region = `de|${deStateOf(lat, lon)}`;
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
  return hoursFor(v, hoursKey(v, lat, lon, country, sun), lat, lon, now, country, sun);
}

/** hoursAt() for a trimmed, non-empty value whose memo key is already known. */
function hoursFor(v, key, lat, lon, now, country, sun) {
  if (!ohLib) return UNKNOWN_HOURS;
  const t = now.getTime();
  if (evalMemo.t !== t) evalMemo = { t, map: new Map() };
  const hit = evalMemo.map.get(key);
  if (hit) return hit;
  const oh = parsedHours(key, v, lat, lon, country, sun);
  if (!oh) return UNKNOWN_HOURS;
  let r = UNKNOWN_HOURS;
  try {
    // One iterator for unknown/state/next change: oh.getUnknown/getState/getNextChange each
    // build their own (the library's getNextChange is exactly this loop).
    const it = oh.getIterator(now);
    const unknown = it.getUnknown();
    if (!unknown) {
      const open = !!it.getState();
      let closesAt = null;
      if (open) {
        // Always bound the search: open-ended rules like "Mo-Su,PH 00:00+" make an unbounded
        // getNextChange loop forever (froze the page in Manchester, 2026-12-14).
        const limit = new Date(t + NEXT_CHANGE_LIMIT_MS);
        const state = it.getState();
        while (it.advance(limit)) {
          if (it.getState() !== state || it.getUnknown() !== unknown) {
            const next = it.getDate();
            if (next instanceof Date && !isNaN(next)) closesAt = next;
            break;
          }
        }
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

/**
 * Cigarettes mode, any country (what tiles and the Overpass query hold): see F_CIG_ALL.
 * `nlOnly`: the narrower NL set (F_CIG_NL).
 */
function isCigaretteCandidate(t, nlOnly = false) {
  if (t.tobacco === 'no') return false;
  const shop = t.shop;
  if (shop === 'tobacco' || shop === 'newsagent') return true;
  if (shop && (TOBACCO_YES_RE.test(t.tobacco || '') || CIG_BRANDS.includes(String(t.brand || '').toLowerCase()))) return true;
  if (nlOnly) return false;
  if (CIG_SHOPS.includes(shop)) return true;
  if (t.amenity === 'fuel') return true;
  return t.amenity === 'vending_machine' && CIG_VENDING_RE.test(t.vending || '');
}

/** Whether a place in `country` ('NL' | 'UK' | 'DE' | null) sells cigarettes (see F_CIG_*). */
export function sellsCigarettes(tags, country) {
  const t = tags || {};
  if (!isCigaretteCandidate(t, country === 'NL')) return false;
  const shop = t.shop;
  if (shop === 'tobacco' || TOBACCO_YES_RE.test(t.tobacco || '')) return true;
  const deny = CIG_NO_BRANDS[country];
  if (deny && [t.brand, t.name].some((v) => v && deny.includes(String(v).toLowerCase()))) return false;
  if (country === 'NL') return true; // newsagent / Primera / AKO
  if (t.amenity === 'vending_machine' && !shop) return country !== 'UK'; // banned in the UK
  if (shop === 'alcohol') return country === 'UK'; // UK off-licences; a German shop=alcohol is a Getränkemarkt
  return true;
}

const VENUE_KINDS = { bar: 'Bar', pub: 'Pub', biergarten: 'Beer garden', nightclub: 'Nightclub' };

function kindOf(tags, country, mode) {
  if ((mode === 'bar' || mode === 'club') && VENUE_KINDS[tags.amenity]) return VENUE_KINDS[tags.amenity];
  if (mode === 'cigarettes') {
    if (tags.shop === 'tobacco') return country === 'NL' ? 'Tabakszaak' : 'Tobacconist';
    if (tags.amenity === 'vending_machine' && !tags.shop) return 'Cigarette machine';
    if (tags.amenity === 'fuel' && (!tags.shop || tags.shop === 'yes')) return 'Petrol station';
    if (country === 'NL' && tags.shop !== 'newsagent') return 'Tabakszaak';
  }
  if (mode !== 'cigarettes' && isCannabisShop(tags)) return 'Coffeeshop';
  switch (tags.shop) {
    case 'alcohol': return country === 'NL' ? 'Slijterij' : country === 'DE' ? 'Liquor store' : 'Off-licence';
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
 * UK, Germany (and elsewhere): supermarkets, convenience stores, off-licences and drinks shops do;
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
  if (mode === 'cigarettes') return isCigaretteCandidate(t); // per-country rules: sellsCigarettes
  if (mode !== 'cannabis') return false;
  if (t['cannabis:recreational'] === 'no' || t['cannabis:cbd'] === 'only') return false;
  return isCannabisShop(t);
}

const OSM_TYPES = new Set(['node', 'way', 'relation']);

/** Turn raw Overpass elements into Place objects (unfiltered by open state). */
export function toPlaces(elements, opts) {
  return shapePlaces(elements, opts, null);
}

// Per element: what depends only on the element's own position and opening_hours (country,
// opening-hours memo key — polygon tests and German-state lookups). Tiles and cached Overpass
// responses are reused across searches; the entry is checked against tags/coordinates anyway.
const elFacts = new WeakMap(); // element -> { tags, oh, lat, lon, country, hv, sun, hkey }

function factsOf(el, t, plat, plon) {
  let f = elFacts.get(el);
  if (f && f.tags === t && f.oh === t.opening_hours && f.lat === plat && f.lon === plon) return f;
  const country = countryOf(plat, plon);
  const oh = t.opening_hours;
  const hv = typeof oh === 'string' ? oh.trim() : '';
  const sun = hv ? SUN_RE.test(hv) : false;
  f = { tags: t, oh, lat: plat, lon: plon, country, hv, sun, hkey: hv ? hoursKey(hv, plat, plon, country, sun) : null };
  elFacts.set(el, f);
  return f;
}

/**
 * toPlaces() core. `keep(hours)`, if given, drops a place before its object is built
 * (findOpenPlaces only wants open ones; most places are closed at night). `memo` (Map,
 * optional) carries results between calls with the same options except a larger
 * maxDistance (findOpenPlaces' radius steps): element -> place object, or its id if dropped.
 */
function shapePlaces(elements, { lat, lon, mode, now = new Date(), spiritsOnly = false, maxDistance = Infinity }, keep, memo = null) {
  const seen = new Set();
  const out = [];
  for (const el of elements || []) {
    // Shaped in an earlier (narrower) step: the place, or its id string if it was dropped.
    const prev = memo ? memo.get(el) : undefined;
    if (prev !== undefined) {
      const id = typeof prev === 'string' ? prev : prev.id;
      if (seen.has(id)) continue;
      seen.add(id);
      if (typeof prev !== 'string') out.push(prev);
      continue;
    }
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
      if (memo) memo.set(el, id); // dropped unless replaced below
      const f = factsOf(el, t, plat, plon);
      const country = f.country;
      // NL Alcoholwet: no alcohol sales at petrol stations.
      if (mode === 'alcohol' && country === 'NL' && t.amenity === 'fuel') continue;
      if (spiritsOnly && mode === 'alcohol' && !sellsSpirits(t, country)) continue;
      if (mode === 'cigarettes' && !sellsCigarettes(t, country)) continue;
      const hours = f.hv ? hoursFor(f.hv, f.hkey, plat, plon, now, country, f.sun) : UNKNOWN_HOURS;
      if (keep && !keep(hours)) continue;
      const kind = kindOf(t, country, mode);
      const place = {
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
      };
      if (memo) memo.set(el, place);
      out.push(place);
    } catch {
      if (memo) memo.delete(el); // malformed: same outcome when retried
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
 * @returns {Promise<{places: object[], radiusUsed: number, country: 'NL'|'UK'|'DE'|null,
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
    const deadTiles = new Set(); // tiles that failed in this search (see tileElements)
    // A result with any failed tile's area from Overpass is reported as Overpass (live data).
    const done = (places, radiusUsed) => {
      const src = deadTiles.size ? 'overpass' : source;
      return { places, radiusUsed, country, source: src, dataDate: src === 'tiles' ? meta.generated : null };
    };
    let radiusUsed = RADII[RADII.length - 1];
    const shaped = new Map(); // element -> place | id of a dropped one, reused by the next (wider) radius step
    for (const radius of RADII) {
      let elements = null;
      if (source === 'tiles') {
        try {
          elements = await tileElements(meta, mode, variant, lat, lon, radius, ctrl.signal, deadTiles);
        } catch (err) {
          if (!(err instanceof TileError)) throw err;
          source = 'overpass';
        }
      }
      if (!elements) elements = await fetchElements(mode, variant, lat, lon, radius, ctrl.signal);
      if (!ohLib) await withSignal(libP, ctrl.signal);
      let places = shapePlaces(elements, { lat, lon, mode, now, spiritsOnly, maxDistance: radius * 1.05 }, keepHours, shaped);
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
