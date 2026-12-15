#!/usr/bin/env python3
"""Build static shop tiles from OpenStreetMap PBF extracts (see TILES.md).

Usage:
    python scripts/build_tiles.py --out tiles in1.osm.pbf [in2.osm.pbf ...]

Inputs are best pre-filtered with `osmium tags-filter` (see .github/workflows/deploy.yml),
but any .osm / .osm.pbf file works. Relations are resolved from their member ways, so
the input must contain the referenced ways and nodes (tags-filter keeps them by default).
"""
import argparse
import functools
import json
import math
import os
import re
import shutil
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

import osmium
import osmium.filter

TILE_SIZE = 0.25

KEEP_TAGS = (
    'name', 'brand', 'shop', 'amenity', 'opening_hours', 'alcohol',
    'drink:spirits', 'drink:beer', 'drink:wine',
    'cannabis', 'cannabis:recreational', 'cannabis:cbd', 'access', 'tobacco', 'vending',
    'addr:street', 'addr:housenumber', 'addr:postcode', 'addr:city',
)
# Extra (non-OSM) elements keep these too; `source` marks where they came from (e.g. 'overture').
EXTRA_KEEP_TAGS = KEEP_TAGS + ('source',)
DUP_NAME_RADIUS_M = 80   # same/similar name within this distance -> duplicate of the OSM place
DUP_ANY_RADIUS_M = 25    # any OSM place of the same kind this close -> duplicate
NAME_STOPWORDS = {
    'the', 'de', 'het', 'een', 'and', 'en', 'ltd', 'limited', 'bv', 'b', 'v', 'co', 'coffeeshop', 'coffee',
    'shop', 'slijterij', 'wijnen', 'wijnhandel', 'wijnkoperij', 'wines', 'wine', 'drinks', 'off', 'licence',
    'license', 'store', 'liquor', 'liquors', 'bar', 'pub', 'cafe', 'café', 'club', 'nightclub', 'inn',
    'supermarkt', 'supermarket', 'express', 'local', 'to', 'go',
}

ALCOHOL_SHOPS = {'alcohol', 'wine', 'beverages', 'supermarket', 'convenience'}
UK_SMALL_SHOPS = {'newsagent', 'kiosk', 'deli'}
SPIRITS_YES = {'yes', 'retail', 'only'}
DRINK_YES = {'yes', 'retail'}
CANNABIS_YES = {'yes', 'retail', 'only'}
CANNABIS_REC_YES = {'yes', 'only'}
# Bar / club modes; access=private is filtered client-side (the tag is kept).
VENUE_AMENITIES = {'bar', 'pub', 'biergarten', 'nightclub'}
# Cigarettes mode (data.js): the union over countries of what may sell cigarettes; data.js narrows
# it per country (NL: tobacco shops, tobacco=yes, Primera/AKO, newsagents; UK: + small shops and
# fuel; DE/other: + cigarette vending machines).
TOBACCO_YES = {'yes', 'only', 'retail'}
CIG_SHOPS = {'newsagent', 'kiosk', 'convenience', 'supermarket', 'alcohol'}
CIG_BRANDS = {'primera', 'ako'}  # NL tobacco/newsagent chains, matched on brand (case-insensitive)
VENDING_RE = re.compile(r'(^|;)\s*(cigarettes|tobacco)\s*(;|$)')


def is_cigarette_candidate(tags):
    """Places the cigarettes mode can show in any country (tobacco=no never)."""
    if tags.get('tobacco') == 'no':
        return False
    shop = tags.get('shop')
    amenity = tags.get('amenity')
    if shop and (shop == 'tobacco' or shop in CIG_SHOPS or tags.get('tobacco') in TOBACCO_YES
                 or (tags.get('brand') or '').lower() in CIG_BRANDS):
        return True
    if amenity == 'fuel':
        return True
    return amenity == 'vending_machine' and bool(VENDING_RE.search(tags.get('vending') or ''))


def included(tags):
    """Union of every Overpass filter data.js uses (TILES.md 'Inclusion'). `tags` is a dict."""
    shop = tags.get('shop')
    if shop:
        if shop in ALCOHOL_SHOPS and tags.get('alcohol') != 'no':
            return True
        if shop in UK_SMALL_SHOPS and any(
                tags.get('drink:' + d) in DRINK_YES for d in ('beer', 'wine', 'spirits')):
            return True
        if tags.get('drink:spirits') in SPIRITS_YES:
            return True
        if shop == 'cannabis':
            return True
    if tags.get('amenity') == 'coffeeshop' or tags.get('amenity') in VENUE_AMENITIES:
        return True
    if tags.get('cannabis') in CANNABIS_YES:
        return True
    if tags.get('cannabis:recreational') in CANNABIS_REC_YES:
        return True
    return is_cigarette_candidate(tags)


def keep_tags(tags):
    return {k: tags[k] for k in KEEP_TAGS if k in tags}


def tile_key(lat, lon):
    return f'{math.floor(lat / TILE_SIZE)}_{math.floor(lon / TILE_SIZE)}'


def tags_dict(osm_tags):
    return {t.k: t.v for t in osm_tags}


# Every inclusion rule needs one of these keys (see included()), so objects without any of them
# are dropped by libosmium's C++ filters before they ever reach Python.
CANDIDATE_KEYS = ('shop', 'amenity', 'cannabis', 'cannabis:recreational')


def scan_relations(path):
    """Pass 1 (relations only): candidate multipolygons -> {id: (tags, [way ids], [node ids])}."""
    fp = (osmium.FileProcessor(path, osmium.osm.RELATION)
          .with_filter(osmium.filter.TagFilter(('type', 'multipolygon')))
          .with_filter(osmium.filter.KeyFilter(*CANDIDATE_KEYS)))
    relations = {}
    for r in fp:
        tags = tags_dict(r.tags)
        if not included(tags):
            continue
        ways = []
        nodes = []
        for m in r.members:
            if m.type == 'w':
                ways.append(m.ref)
            elif m.type == 'n':
                nodes.append(m.ref)
        relations[r.id] = (tags, ways, nodes)
    return relations


class WayGeometry:
    """Pass 2 helper: bboxes of relation member ways and missing-location count."""

    def __init__(self, needed_ways):
        self.needed_ways = needed_ways
        self.way_bbox = {}  # way id -> (minlat, minlon, maxlat, maxlon)
        self.bad_locations = 0

    def points(self, w):
        pts = []
        for nd in w.nodes:
            loc = nd.location
            if loc.valid():
                pts.append((nd.ref, loc.lat, loc.lon))
            else:
                self.bad_locations += 1
        return pts

    def add_bbox(self, wid, pts):
        lats = [p[1] for p in pts]
        lons = [p[2] for p in pts]
        self.way_bbox[wid] = (min(lats), min(lons), max(lats), max(lons))


class MemberWayHandler(osmium.SimpleHandler):
    """Receives the ways the key filter dropped; only relation member ways matter there."""

    def __init__(self, geom):
        super().__init__()
        self.geom = geom
        self.needed_ways = geom.needed_ways

    def way(self, w):
        if w.id in self.needed_ways:
            pts = self.geom.points(w)
            if pts:
                self.geom.add_bbox(w.id, pts)


def collect(path, index, needed_ways, out):
    """Pass 2 (with node locations): collect nodes and ways, and member-way bboxes."""
    geom = WayGeometry(needed_ways)
    fp = (osmium.FileProcessor(path, osmium.osm.NODE | osmium.osm.WAY)
          .with_locations(index)
          .with_filter(osmium.filter.KeyFilter(*CANDIDATE_KEYS)))
    if needed_ways:
        fp.handler_for_filtered(MemberWayHandler(geom))
    for o in fp:
        if o.is_node():
            loc = o.location
            if not loc.valid():
                continue
            tags = tags_dict(o.tags)
            if not included(tags):
                continue
            out[('node', o.id)] = {
                'type': 'node', 'id': o.id, 'lat': round(loc.lat, 6), 'lon': round(loc.lon, 6),
                'tags': keep_tags(tags),
            }
            continue
        tags = tags_dict(o.tags)
        want_center = included(tags)
        is_member = o.id in needed_ways
        if not want_center and not is_member:
            continue
        pts = geom.points(o)
        if not pts:
            continue
        if is_member:
            geom.add_bbox(o.id, pts)
        if want_center:
            # Centroid of the distinct node locations (closed ways repeat the first node).
            seen = {}
            for ref, lat, lon in pts:
                seen[ref] = (lat, lon)
            lat = sum(p[0] for p in seen.values()) / len(seen)
            lon = sum(p[1] for p in seen.values()) / len(seen)
            out[('way', o.id)] = {
                'type': 'way', 'id': o.id,
                'center': {'lat': round(lat, 6), 'lon': round(lon, 6)},
                'tags': keep_tags(tags),
            }
    return geom, fp.node_location_storage


def process_file(path, out, index):
    relations = scan_relations(path)
    needed_ways = set()
    for _tags, ways, _nodes in relations.values():
        needed_ways.update(ways)
    geom, store = collect(path, index, needed_ways, out)
    node_loc = {}  # relation node members, looked up in the location index
    for _tags, _ways, nodes in relations.values():
        for n in nodes:
            if n not in node_loc:
                try:
                    loc = store.get(n)
                except (KeyError, ValueError):
                    continue
                if loc.valid():
                    node_loc[n] = (loc.lat, loc.lon)
    missing_rel = 0
    for rid, (tags, ways, nodes) in relations.items():
        boxes = [geom.way_bbox[w] for w in ways if w in geom.way_bbox]
        boxes += [(la, lo, la, lo) for la, lo in (node_loc[n] for n in nodes if n in node_loc)]
        if not boxes:
            missing_rel += 1
            continue
        lat = (min(b[0] for b in boxes) + max(b[2] for b in boxes)) / 2
        lon = (min(b[1] for b in boxes) + max(b[3] for b in boxes)) / 2
        out[('relation', rid)] = {
            'type': 'relation', 'id': rid,
            'center': {'lat': round(lat, 6), 'lon': round(lon, 6)},
            'tags': keep_tags(tags),
        }
    return geom.bad_locations, missing_rel


def point_of(el):
    if 'lat' in el:  # nodes, compact elements and extra (non-OSM) point elements
        return el['lat'], el['lon']
    return el['center']['lat'], el['center']['lon']


_WORD_RE = re.compile(r'[^\W_]+')  # runs of str.isalnum() characters


@functools.lru_cache(maxsize=1 << 16)
def _value_tokens(v):
    v = v.split('|')[0].lower().replace('&', ' ')
    words = _WORD_RE.findall(v)
    kept = frozenset(w for w in words if w not in NAME_STOPWORDS and len(w) > 1)
    return kept or frozenset(words)


def name_tokens(tags):
    """Normalised name/brand tokens for duplicate matching ('Gall & Gall | Den Haag | X 1' -> {'gall'})."""
    toks = set()
    for key in ('name', 'brand'):
        v = tags.get(key)
        if v:
            toks |= _value_tokens(v)
    return toks


def kind_of(tags):
    """Coarse kind for the 'any place this close' duplicate rule: a slijterij next to a supermarket,
    or a club next to a pub, are different places."""
    amenity = tags.get('amenity')
    if amenity == 'coffeeshop' or tags.get('shop') == 'cannabis' or tags.get('cannabis'):
        return 'cannabis'
    if amenity == 'nightclub':
        return 'club'
    if amenity in VENUE_AMENITIES:
        return 'bar'
    if tags.get('shop') in ('supermarket', 'convenience'):
        return 'grocery'
    # Cigarettes mode: tobacconists, fuel stations and vending machines are not liquor stores.
    if tags.get('shop') == 'tobacco' or (tags.get('brand') or '').lower() in CIG_BRANDS:
        return 'tobacco'
    if amenity == 'fuel' and not tags.get('shop'):
        return 'fuel'
    if amenity == 'vending_machine':
        return 'vending'
    return 'liquor'


def _dist_m(a, b):
    lat1, lon1 = a
    lat2, lon2 = b
    x = math.radians(lon2 - lon1) * math.cos(math.radians((lat1 + lat2) / 2))
    y = math.radians(lat2 - lat1)
    return 6371000 * math.hypot(x, y)


def merge_extras(elements, extras):
    """Add non-OSM elements (e.g. Overture) to `elements` unless they duplicate an OSM element
    or an extra already added. Returns (added, dropped_as_duplicate)."""
    cell = 0.002  # ~220 m lat; a 3x3 neighbourhood of cells covers DUP_NAME_RADIUS_M
    grid = defaultdict(list)

    def key(lat, lon):
        return math.floor(lat / cell), math.floor(lon / cell)

    def add_to_grid(p, tags):
        grid[key(*p)].append((p, kind_of(tags), name_tokens(tags)))

    def is_dup(p, kind, toks):
        ki, kj = key(*p)
        for di in (-1, 0, 1):
            for dj in (-1, 0, 1):
                for q, qkind, qtoks in grid.get((ki + di, kj + dj), ()):
                    d = _dist_m(p, q)
                    if d <= DUP_ANY_RADIUS_M and qkind == kind:
                        return True
                    if d <= DUP_NAME_RADIUS_M and toks & qtoks:
                        return True
        return False

    for el in elements.values():
        add_to_grid(point_of(el), el['tags'])
    added = dropped = 0
    for ex in extras:
        try:
            p = (float(ex['lat']), float(ex['lon']))
            tags = ex['tags']
            ex_id = ex['id']
            kind, toks = kind_of(tags), name_tokens(tags)
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if not included(tags):
            continue
        if is_dup(p, kind, toks):
            dropped += 1
            continue
        el_type = str(ex.get('type') or 'extra')
        if el_type in ('node', 'way', 'relation'):
            el_type = 'extra'  # never collide with OSM ids
        elements[(el_type, ex_id)] = {
            'type': el_type, 'id': ex_id, 'lat': p[0], 'lon': p[1],
            'tags': {k: tags[k] for k in EXTRA_KEEP_TAGS if k in tags},
        }
        add_to_grid(p, tags)
        added += 1
    return added, dropped


# Output format (TILES.md "Tile layout"). Every change here must stay readable by app versions
# already in the wild, since a cached app can meet freshly built tiles:
#  - coordinates rounded to 5 decimals (~1.1 m), plenty for distance/bearing;
#  - ways/relations carry their center as top-level lat/lon (data.js coordsOf() has always read
#    top-level lat/lon before `center`), saving the nested object;
#  - only tags the client reads (addr:postcode is never shown, so it is dropped);
#  - extra (non-OSM) places have their own `type` (e.g. 'overture'), a string id and a `source` tag.
COORD_DECIMALS = 5
TILE_TAGS = tuple(k for k in EXTRA_KEEP_TAGS if k != 'addr:postcode')


def tile_element(el):
    """Compact, client-compatible form of a collected element for writing into a tile."""
    lat, lon = point_of(el)
    tags = el['tags']
    return {
        'type': el['type'], 'id': el['id'],
        'lat': round(lat, COORD_DECIMALS), 'lon': round(lon, COORD_DECIMALS),
        'tags': {k: tags[k] for k in TILE_TAGS if k in tags},
    }


# Per-mode tiles (TILES.md "Per-mode tiles"): tiles/<mode>/<key>.json hold only the elements a
# mode can use, so e.g. club mode downloads a few nightclubs instead of every shop and pub.
# Each is a superset of what data.js matchesQuery() selects for that mode in any variant.
MODE_NAMES = ('alcohol', 'cannabis', 'bar', 'club', 'cigarettes')


def modes_of(tags):
    """Modes whose client filter can select an element with these (kept) tags."""
    modes = []
    shop = tags.get('shop')
    if shop and ((shop in ALCOHOL_SHOPS and tags.get('alcohol') != 'no')
                 or (shop in UK_SMALL_SHOPS and any(
                     tags.get('drink:' + d) in DRINK_YES for d in ('beer', 'wine', 'spirits')))
                 or tags.get('drink:spirits') in SPIRITS_YES):
        modes.append('alcohol')
    if (shop == 'cannabis' or tags.get('amenity') == 'coffeeshop'
            or tags.get('cannabis') in CANNABIS_YES
            or tags.get('cannabis:recreational') in CANNABIS_REC_YES):
        modes.append('cannabis')
    amenity = tags.get('amenity')
    if amenity in ('bar', 'pub', 'biergarten'):
        modes.append('bar')
    if amenity == 'nightclub':
        modes.append('club')
    if is_cigarette_candidate(tags):
        modes.append('cigarettes')
    return modes


# Per-mode tiles carry only the tags (and values) that data.js reads for that mode, and leave out
# elements its matchesMode() always rejects there, so search results are identical to the
# all-mode tiles (tests/data.test.mjs compares them). Old cached apps never read per-mode tiles:
# those arrived with this data.js. Common to every mode: name (brand only as its fallback),
# opening_hours, the address and `source` (only when it differs from the element type).
COMMON_TAGS = ('name', 'opening_hours', 'addr:street', 'addr:housenumber', 'addr:city')


def _alcohol_tags(t):
    """Alcohol mode: matchesQuery/matchesMode, sellsSpirits, the NL fuel rule and kindOf()."""
    if t.get('alcohol') == 'no':
        return None  # matchesMode drops it
    out = {'shop': t['shop']}
    if 'drink:spirits' in t:
        out['drink:spirits'] = t['drink:spirits']
    if t['shop'] in UK_SMALL_SHOPS:
        for k in ('drink:beer', 'drink:wine'):
            if k in t:
                out[k] = t[k]
    if t.get('amenity') in ('fuel', 'coffeeshop'):  # NL fuel rule / kindOf 'Coffeeshop'
        out['amenity'] = t['amenity']
    if t.get('cannabis') in CANNABIS_YES:  # kindOf 'Coffeeshop'
        out['cannabis'] = t['cannabis']
    if t.get('cannabis:recreational') in CANNABIS_REC_YES:
        out['cannabis:recreational'] = t['cannabis:recreational']
    return out


def _cannabis_tags(t):
    """Cannabis mode: only the tags that make isCannabisShop() true (kind is always 'Coffeeshop')."""
    if t.get('cannabis:recreational') == 'no' or t.get('cannabis:cbd') == 'only':
        return None  # matchesMode drops it
    out = {}
    if t.get('shop') == 'cannabis':
        out['shop'] = 'cannabis'
    if t.get('amenity') == 'coffeeshop':
        out['amenity'] = 'coffeeshop'
    if t.get('cannabis') in CANNABIS_YES:
        out['cannabis'] = t['cannabis']
    if t.get('cannabis:recreational') in CANNABIS_REC_YES:
        out['cannabis:recreational'] = t['cannabis:recreational']
    return out


def _venue_tags(t):
    """Bar / club modes: amenity only (kindOf uses it); access=private is never shown."""
    if t.get('access') == 'private':
        return None
    return {'amenity': t['amenity']}


def _cigarette_tags(t):
    """Cigarettes mode: what the per-country rules read. brand is always kept (Primera/AKO and
    the UK brand exclusions match on it), not only as the name fallback."""
    if not is_cigarette_candidate(t):
        return None  # includes tobacco=no
    out = {k: t[k] for k in ('shop', 'amenity', 'tobacco', 'brand') if k in t}
    if t.get('amenity') == 'vending_machine' and 'vending' in t:
        out['vending'] = t['vending']
    return out


MODE_TAGS = {'alcohol': _alcohol_tags, 'cannabis': _cannabis_tags, 'bar': _venue_tags, 'club': _venue_tags,
             'cigarettes': _cigarette_tags}


def mode_element(el, mode):
    """`el` (a tile element) slimmed for tiles/<mode>/, or None if that mode never shows it."""
    t = el['tags']
    tags = MODE_TAGS[mode](t)
    if tags is None:
        return None
    for k in COMMON_TAGS:
        if k in t:
            tags[k] = t[k]
    if 'brand' in t and not t.get('name'):  # data.js: name || brand || kind
        tags['brand'] = t['brand']
    if 'source' in t and t['source'] != el['type']:  # data.js: source || type
        tags['source'] = t['source']
    return {**el, 'tags': tags}


def write_mode_tiles(tiles, out_dir):
    """Write tiles/<mode>/<key>.json next to the all-mode tiles (`tiles`: key -> sorted elements).

    Returns ({mode: [keys with at least one element]}, bytes written). Tiles with no element
    for a mode are not written; meta.json lists the keys that exist per mode.
    """
    per_mode = {m: defaultdict(list) for m in MODE_NAMES}
    for key, els in tiles.items():
        for el in els:
            for m in modes_of(el['tags']):
                slim = mode_element(el, m)
                if slim is not None:
                    per_mode[m][key].append(slim)
    total_bytes = 0
    for m, mtiles in per_mode.items():
        mdir = os.path.join(out_dir, m)
        shutil.rmtree(mdir, ignore_errors=True)
        os.makedirs(mdir)
        for key, els in mtiles.items():
            data = json.dumps({'elements': els}, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
            with open(os.path.join(mdir, f'{key}.json'), 'wb') as f:
                f.write(data)
            total_bytes += len(data)
    return {m: list(mtiles) for m, mtiles in per_mode.items()}, total_bytes


def write_tiles(elements, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    # Remove stale tiles from a previous run.
    for name in os.listdir(out_dir):
        if name.endswith('.json'):
            os.remove(os.path.join(out_dir, name))
    tiles = defaultdict(list)
    for el in elements.values():
        out = tile_element(el)
        tiles[tile_key(out['lat'], out['lon'])].append(out)
    order = {'node': 0, 'way': 1, 'relation': 2}
    total_bytes = 0
    for key, els in tiles.items():
        els.sort(key=lambda e: (order.get(e['type'], 3), e['type'], str(e['id']).zfill(20)))
        data = json.dumps({'elements': els}, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        with open(os.path.join(out_dir, f'{key}.json'), 'wb') as f:
            f.write(data)
        total_bytes += len(data)
    mode_keys, mode_bytes = write_mode_tiles(tiles, out_dir)
    total_bytes += mode_bytes

    def sort_key(k):
        a, b = k.split('_')
        return int(a), int(b)

    meta = {
        'version': 1,
        'generated': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'tileSize': TILE_SIZE,
        'count': len(elements),
        'tiles': sorted(tiles, key=sort_key),
        # Ignored by older clients, which keep reading the all-mode tiles.
        'modes': {m: sorted(keys, key=sort_key) for m, keys in mode_keys.items()},
    }
    data = json.dumps(meta, separators=(',', ':'))
    with open(os.path.join(out_dir, 'meta.json'), 'w', encoding='utf-8') as f:
        f.write(data)
    total_bytes += len(data)
    return len(tiles), total_bytes


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', required=True, help='output directory (e.g. tiles)')
    ap.add_argument('--index', default='flex_mem',
                    help="pyosmium node location index (default flex_mem; e.g. 'sparse_file_array,nodes.idx')")
    ap.add_argument('--extra', action='append', default=[],
                    help='JSON file {"elements": [...]} of non-OSM places (e.g. from build_overture.py); '
                         'merged after OSM, duplicates of OSM places dropped. Repeatable; a missing or '
                         'invalid file is skipped with a warning.')
    ap.add_argument('inputs', nargs='+', help='.osm.pbf / .osm input files')
    args = ap.parse_args(argv)

    elements = {}  # (type, id) -> element; dedupes across inputs
    for path in args.inputs:
        before = len(elements)
        bad, missing_rel = process_file(path, elements, args.index)
        print(f'{path}: +{len(elements) - before} elements'
              f' ({bad} missing node locations, {missing_rel} relations without geometry)', file=sys.stderr)

    if not elements:
        print('error: no elements found', file=sys.stderr)
        return 1

    for path in args.extra:
        try:
            with open(path, encoding='utf-8') as f:
                extras = json.load(f)['elements']
            if not isinstance(extras, list):
                raise TypeError('"elements" is not a list')
        except (OSError, ValueError, KeyError, TypeError) as err:
            print(f'warning: skipping extra {path}: {err}', file=sys.stderr)
            continue
        added, dropped = merge_extras(elements, extras)
        print(f'{path}: +{added} elements ({dropped} duplicates of existing places dropped)', file=sys.stderr)

    n_tiles, total_bytes = write_tiles(elements, args.out)

    by_type = Counter(el['type'] for el in elements.values())
    by_kind = Counter(
        ('shop=' + el['tags']['shop']) if 'shop' in el['tags']
        else ('amenity=' + el['tags']['amenity']) if 'amenity' in el['tags']
        else 'other'
        for el in elements.values() if el['type'] in ('node', 'way', 'relation'))
    by_kind.update(f"{el['tags'].get('source', el['type'])} (extra)" for el in elements.values()
                   if el['type'] not in ('node', 'way', 'relation'))
    print(f'elements: {len(elements)} ({", ".join(f"{k}={v}" for k, v in sorted(by_type.items()))})')
    for kind, n in by_kind.most_common():
        print(f'  {kind}: {n}')
    print(f'tiles: {n_tiles}  total bytes: {total_bytes} ({total_bytes / 1e6:.2f} MB) -> {args.out}/')
    return 0


if __name__ == '__main__':
    sys.exit(main())
