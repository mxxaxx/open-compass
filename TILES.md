# Static tile data — shared contract

Why: public Overpass servers are overloaded/unreliable and discourage app backends. A GitHub Action exports all
relevant NL + UK + Germany shops, bars and clubs from OpenStreetMap once a day into small static JSON tiles, deployed with the site to
GitHub Pages. The app reads tiles first; Overpass is only a fallback.

## Deployment
- `.github/workflows/deploy.yml`: on push to main, daily cron (03:17 UTC), workflow_dispatch.
  Job 1 builds tiles (Geofabrik extracts → osmium/pyosmium → `tiles/`), assembles `_site/` = repo files
  (exclude `.github/`, `tests/`, `scripts/`, `*.md` except none needed, `.git`) + `tiles/`, uploads with
  `actions/upload-pages-artifact@v3` and deploys with `actions/deploy-pages@v4` (permissions pages:write, id-token:write;
  environment github-pages; concurrency group "pages"). Pages source will be switched to "GitHub Actions".
- If tile building fails, the deploy must still go out without tiles (app falls back to Overpass) — or better,
  fail the tile step only and keep last successful tiles? Keep it simple: tile failure → deploy without tiles.
- Sources (download.openstreetmap.fr mirror first — Geofabrik refuses GitHub runners — Geofabrik as backup):
  `extracts/europe/netherlands-latest.osm.pbf` (~1.3 GB), `extracts/europe/united_kingdom-latest.osm.pbf`
  (Great Britain + Northern Ireland, ~2.1 GB), `extracts/europe/germany-latest.osm.pbf` (~4.5 GB).
  Raw PBFs are not cached (an ~8 GB entry sat at the 10 GB repo cache limit, kept getting evicted, and cost
  ~2.5 min/run to restore + save). Each run probes the Last-Modified/ETag of every source; only the small
  `osmium tags-filter` output is cached, keyed by those versions + deploy.yml's hash. A hit (same-day pushes)
  skips download and filter entirely; a miss (nightly, new extracts) downloads, filters and deletes each region
  in parallel, so NL/UK are filtered while Germany is still downloading. tags-filter needs two passes over a
  file (to keep the nodes of matching ways), so it can't stream from curl. Unused preinstalled toolchains are
  only deleted if free disk is under 14 GB. The extracts overlap at borders; build_tiles.py dedupes elements
  by (type, id). Doc/test-only pushes don't trigger a rebuild at all.

## Tile layout (under the site root, relative paths)
- `tiles/meta.json`:
  `{ "version": 1, "generated": "<ISO UTC>", "tileSize": 0.25, "count": <elements>, "tiles": ["209_19", ...],
     "modes": { "alcohol": ["209_19", ...], "cannabis": [...], "bar": [...], "club": [...], "cigarettes": [...] } }`
  (`modes` since Dec 2026; older clients ignore it, newer clients without it use the all-mode tiles.)
- Tile key: `${Math.floor(lat / 0.25)}_${Math.floor(lon / 0.25)}` (integers, may be negative, e.g. `205_-1`).
- `tiles/<key>.json`: `{ "elements": [ ... ] }` in Overpass JSON shape so data.js can reuse its code:
  - node: `{ "type":"node", "id":123, "lat":52.1, "lon":4.3, "tags":{...} }`
  - way/relation: `{ "type":"way", "id":456, "lat":52.1, "lon":4.3, "tags":{...} }` — the center point as
    top-level lat/lon (data.js `coordsOf()` reads top-level lat/lon first, `center` second, in every version;
    tiles built before Dec 2026 use `"center":{"lat":..,"lon":..}` and are still read).
  - coordinates rounded to 5 decimals (~1.1 m; older tiles: 6); an element goes in the tile containing its
    (rounded) point.
- Tags kept (drop all others): name, brand, shop, amenity, opening_hours, alcohol, drink:spirits, drink:beer,
  drink:wine, cannabis, cannabis:recreational, cannabis:cbd, access, addr:street, addr:housenumber, addr:city.
  (addr:postcode is neither filtered on nor shown by the client, so it is not written; older tiles have it.)
- Format compatibility: a cached old app can meet new tiles and vice versa, so tile changes must stay readable
  by every released data.js (same `{elements:[...]}` shape, `version: 1` meta). A per-tile string table /
  columnar encoding was measured (synthetic 61k-element NL+UK set): raw -53% but gzip only -3% vs the
  current format, so it isn't worth breaking old clients for. Grid: 0.25° kept; 0.125° would cut the
  first-search download (~16 → ~8 KB gzip) but quadruple meta.json (~1.9 → ~7.5 KB gzip, on the critical
  path every session) and file count, and the 15/40 km steps need 14/67 requests instead of 6/21.
- Per-mode tiles `tiles/<mode>/<key>.json` (same `{elements:[...]}` shape), written next to the all-mode
  tiles by `write_mode_tiles()`: only the elements that mode's client filter can select in any variant
  (`modes_of()`; alcohol = every alcohol rule incl. UK small shops and any shop with drink:spirits;
  cannabis; bar = bar/pub/biergarten; club = nightclub). `mode_element()` then slims each element to
  what data.js reads in that mode: elements matchesMode() always rejects there are left out
  (alcohol=no; cannabis:recreational=no / cannabis:cbd=only; access=private bars/clubs), and tags keep
  only name, opening_hours, address, brand (only without a name), `source` (only if != type) plus the
  mode's own keys (alcohol: shop, drink:spirits, drink:beer/wine on UK small shops, amenity=fuel|coffeeshop,
  cannabis yes-values; cannabis: the yes-values of shop/amenity/cannabis/cannabis:recreational; bar/club:
  amenity). Search results are identical (tests/test_build_tiles.py test_mode_element_same_places).
  Synthetic 267k-element NL+UK+DE set: per-mode tiles 48.3 → 44.7 MB raw (gzip alcohol 4.46 → 4.28 MB,
  bar 4.00 → 3.84, club 0.81 → 0.77, cannabis 0.13 → 0.12); real OSM tags are richer, so likely more.
  A mode's tile exists only if it has an element; `meta.modes[mode]` lists those keys. data.js loads
  the per-mode tiles when meta advertises the mode, falls back to the all-mode tile if a per-mode file
  can't be loaded, and `prefetch(lat, lon, mode)` warms the mode's tiles. All-mode tiles stay for
  cached older apps. Measured on a synthetic 115k-element NL+UK set (913 tiles), gzip per first search
  (1.5 km, avg over 400 population-weighted points): alcohol 63 → 30 KB, bar 63 → 31 KB, cannabis
  (NL) 18.5 → 1.4 KB, club 63 → 2.2 KB; meta.json 2.0 → 2.9 KB. Deploy: 914 → 3075 files,
  19 → 39 MB raw (3.2 → 6.7 MB gzip).
- Inclusion (union of every Overpass filter data.js uses, so the client can filter per mode):
  - shop ∈ {alcohol, wine, beverages, supermarket, convenience} and alcohol != no
  - shop ∈ {newsagent, kiosk, deli} with any of drink:beer|drink:wine|drink:spirits ∈ {yes, retail}
  - any shop with drink:spirits ∈ {yes, retail, only}
  - shop=cannabis; amenity=coffeeshop; cannabis ∈ {yes, retail, only}; cannabis:recreational ∈ {yes, only}
  - amenity ∈ {bar, pub, biergarten, nightclub} (bar / club modes; `access=private` is kept and filtered client-side)
  - cigarettes mode (all with tobacco != no): shop=tobacco; any shop with tobacco ∈ {yes, only, retail}; shop ∈
    {newsagent, kiosk, convenience, supermarket, alcohol}; amenity=fuel; amenity=vending_machine with vending
    cigarettes/tobacco; any shop with brand Primera/AKO. The client narrows per country (data.js sellsCigarettes:
    NL tobacco shops only; UK no machines; DE no shop=alcohol). Tiles also keep the `tobacco` and `vending` tags.
  - `osmium tags-filter` pre-step (both workflows; the three extracts are filtered in parallel): `nwr/shop=alcohol,wine,beverages,supermarket,convenience,cannabis,newsagent,kiosk,deli,tobacco`
    `nwr/amenity=coffeeshop,bar,pub,biergarten,nightclub,fuel,vending_machine` `nwr/cannabis` `nwr/cannabis:recreational` `nwr/drink:spirits`
    `nwr/tobacco` `nwr/brand=Primera,AKO,Ako`
  - nodes, ways (center = centroid of node locations / bbox center), multipolygon relations (bbox/centroid center).
- Minified JSON. Expect a few MB total.

## Client (data.js)
- Fetch `./tiles/meta.json` once per session (5 min memo); if missing/invalid → Overpass path as today.
- For a search radius R around (lat, lon): compute the lat/lon bbox, load every listed tile intersecting it
  (in parallel, memoised), keep elements within R (haversine) that match the mode/variant filter
  (a JS mirror of the Overpass filters), then feed them to the existing toPlaces()/open-hours pipeline.
- Radius expansion stays 1500 → 5000 → 15000 → 40000 m (tiles are cheap; the 40 km step can use the full set).
- If tiles say "no open place within 40 km", that's the answer (don't hit Overpass). Only fall back to Overpass when
  meta.json or a needed tile can't be fetched.
- Service worker: meta.json network-first (2 s, then cached copy); tiles in their own cache keyed by meta `generated` (served with no request while meta names that generation, ~300 entries), network-first otherwise.
- Countries (`countryOf()`): NL (rough polygon, checked first so it wins at the NL/DE border), UK (box minus
  Ireland/France), DE (rough polygon `DE_POLY`; Belgium, Luxembourg, France, Switzerland, Austria, Czechia,
  Poland and Denmark stay `null`). Opening hours use the country's public holidays: UK per nation, DE per
  state (`deStateOf()`: Berlin/Hamburg/Bremen polygons, else the nearest of ~350 reference towns). Alcohol
  mode in DE uses the UK rules (`'uk'` variant: kiosks/newsagents with drink:* tags, e.g. Spätis;
  supermarkets count as selling spirits). Coffeeshop mode stays NL-only.
