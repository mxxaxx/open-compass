# Open Compass — build spec (shared contract for all workers)

Static site, no build step at runtime, served from GitHub Pages at `https://mxxaxx.github.io/open-compass/`
(so ALL paths must be RELATIVE, e.g. `./app.js`, never `/app.js`). Plain ES modules, no frameworks.
Target: iPhone Safari, installed to home screen as a PWA. Must also work in desktop browsers (arrow falls back to
pointing relative to north, with a note "no compass sensor").

Two modes the user switches between (segmented toggle at top):
- `alcohol`: nearest currently-open shop selling alcohol in NL, UK or Germany.
- `cannabis`: nearest currently-open cannabis coffeeshop (NL only).

## File layout (repo root)
- `index.html` — markup, links `styles.css`, loads `app.js` as `type="module"`, registers manifest + apple meta tags.
- `styles.css`
- `app.js` — UI controller: mode toggle, geolocation, heading sensor, arrow rotation, rendering. (UI worker)
- `geo.js` — `haversine(lat1, lon1, lat2, lon2) -> metres`, `bearing(lat1, lon1, lat2, lon2) -> degrees 0..360 from true north`, `formatDistance(m) -> "350 m" | "1.2 km"`. (data worker)
- `data.js` — data layer. (data worker)
- `vendor/opening_hours.mjs` — self-contained minified ESM bundle of npm `opening_hours` (+ suncalc), holiday data trimmed to NL/GB/BE/DE/IE; regenerate with `node scripts/build_vendor.mjs`. (data worker)
- `manifest.webmanifest`, `sw.js`, `icons/` (PWA worker)

## data.js contract
```js
export const MODES = { alcohol: {...}, cannabis: {...} };
// Returns places sorted by distance, ONLY those open at `now` (default new Date()).
// Each: { id, name, lat, lon, distance /*m*/, bearing /*deg*/, kind /*human label e.g. "Supermarket", "Off-licence", "Coffeeshop"*/,
//         closesAt /*Date|null*/, hoursKnown /*bool*/, address /*string|null*/ }
export async function findOpenPlaces({ lat, lon, mode, now, signal }) -> Promise<{ places: Place[], radiusUsed: number, country: 'NL'|'UK'|'DE'|null }>
```
- Query Overpass API (POST to `https://overpass-api.de/api/interpreter`, fallback `https://overpass.kumi.systems/api/interpreter`, then `https://maps.mail.ru/osm/tools/overpass/api/interpreter`), `[out:json][timeout:25]`, `out center tags;` so ways/relations get a centre.
- Search radius expands: 1500 m → 5000 m → 15000 m → 40000 m until at least one OPEN place is found.
- Alcohol tags (nodes+ways): shop=alcohol|wine|beverages|supermarket|convenience; shop=kiosk is NOT included. Also include any shop with `drink:wine`/`drink:beer`/`drink:spirits` in yes|retail? Keep it simple: the shop list above, but EXCLUDE elements tagged `alcohol=no` or `drink:*`... only exclude `alcohol=no`. Also ensure NL convenience/supermarket count (in NL supermarkets sell beer/wine; spirits only in slijterij=shop=alcohol — all count).
- Cannabis tags: `shop=cannabis`, `amenity=coffeeshop` (rare), and `cannabis=yes` / `cannabis=retail` on any node/way; restrict to NL by area query `area["ISO3166-1"="NL"][admin_level=2]` OR simpler: just search around the user and mark country from coordinates. If user is not in NL in cannabis mode, the UI shows "Coffeeshops are only in the Netherlands" — data.js exports `countryOf(lat, lon) -> 'NL'|'UK'|'DE'|null` using rough bounding polygons (DE: `DE_POLY`, NL wins at the border) (NL bbox ≈ lat 50.75–53.7, lon 3.2–7.25; UK ≈ lat 49.8–60.9, lon -8.7–1.8, Northern Ireland included). Bbox overlap is negligible; good enough.
- Opening hours: use `opening_hours` lib with `{lat, lon, address: {country_code: 'nl'|'gb', state: ''}}` nominatim object for public holidays. Element is "open" if `oh.getState(now)` true. If tag is missing or unparseable: treat as UNKNOWN; such places are EXCLUDED by default (user wants only open places) — but if no hours-known open place is found within max radius, return nothing.
  Actually: include unknown-hours places only behind an option `includeUnknown` (default false) so the UI can offer a toggle later.
- `closesAt` = `oh.getNextChange(now)` when open.
- Cache last Overpass response per mode in memory keyed by rounded position (3 decimals) + radius, 5 min TTL, to avoid hammering Overpass on refresh.
- Respect `signal` (AbortController).
- Throw Errors with user-friendly messages ("Couldn't reach the map data server. Try again in a moment.").

## app.js / UI behaviour
- On first load show a big "Start" button (iOS requires a user gesture for `DeviceOrientationEvent.requestPermission()`). On tap: request orientation permission (if function exists), then `navigator.geolocation.watchPosition` (enableHighAccuracy).
- Heading: iOS `event.webkitCompassHeading` (degrees from north, clockwise). Others: `deviceorientationabsolute` event `alpha` → heading = 360 - alpha. Also account for `screen.orientation.angle` / `window.orientation`. Smooth the rotation (shortest-path angle interpolation, avoid 359→0 spin).
- Arrow rotation = bearing(user→place) − heading.
- Refetch places when user moved > 100 m since last fetch, or every 3 min (opening state changes), or on mode switch. Recompute distance/bearing locally on every position update.
- Show: place name (or kind if no name), kind, distance (big), "Open until 22:00" (local time), address if any, a small "Directions" link to Apple Maps `https://maps.apple.com/?daddr=LAT,LON&dirflg=w`, and the next 2 nearest open alternatives in a small list (tap to make it the target).
- States: idle/start, locating, loading, result, none-found, error (with retry), not-in-NL (cannabis mode), no-compass (desktop).
- Remember last mode in localStorage.
- Visuals: dark, bold, playful but clean. Mode accent colours: alcohol = amber (#f5a524), cannabis = green (#3ddc84). Large circular compass dial with N/E/S/W that rotates with heading, plus a thick arrow. Must fit iPhone screen without scrolling in portrait, respect safe-area insets (`env(safe-area-inset-*)`), `viewport-fit=cover`.
- Footer: "Data © OpenStreetMap contributors" link (required attribution). Small 18+ notice.

## PWA
- `manifest.webmanifest`: name "Open Compass", short_name "Compass", start_url "./", scope "./", display "standalone", background/theme `#0d0f12`, icons 192, 512, maskable 512.
- `index.html` head: `apple-mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style` black-translucent, `apple-touch-icon` 180px, theme-color.
- `sw.js`: precache the app shell (all local files incl. vendor bundle) with a versioned cache name; network-first for navigations, cache-first for local static, NEVER cache Overpass POSTs. Registered from app.js via `navigator.serviceWorker.register('./sw.js')`.
- Icons: generate PNGs (compass needle motif, dark background, amber+green needle halves) — draw with Python Pillow or an SVG rendered to PNG. Also an `icons/icon.svg`.
