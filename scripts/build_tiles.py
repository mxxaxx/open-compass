#!/usr/bin/env python3
"""Build static shop tiles from OpenStreetMap PBF extracts (see TILES.md).

Usage:
    python scripts/build_tiles.py --out tiles in1.osm.pbf [in2.osm.pbf ...]

Inputs are best pre-filtered with `osmium tags-filter` (see .github/workflows/deploy.yml),
but any .osm / .osm.pbf file works. Relations are resolved from their member ways, so
the input must contain the referenced ways and nodes (tags-filter keeps them by default).
"""
import argparse
import json
import math
import os
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone

import osmium
import osmium.filter

TILE_SIZE = 0.25

KEEP_TAGS = (
    'name', 'brand', 'shop', 'amenity', 'opening_hours', 'alcohol',
    'drink:spirits', 'drink:beer', 'drink:wine',
    'cannabis', 'cannabis:recreational', 'cannabis:cbd', 'access',
    'addr:street', 'addr:housenumber', 'addr:postcode', 'addr:city',
)

ALCOHOL_SHOPS = {'alcohol', 'wine', 'beverages', 'supermarket', 'convenience'}
UK_SMALL_SHOPS = {'newsagent', 'kiosk', 'deli'}
SPIRITS_YES = {'yes', 'retail', 'only'}
DRINK_YES = {'yes', 'retail'}
CANNABIS_YES = {'yes', 'retail', 'only'}
CANNABIS_REC_YES = {'yes', 'only'}
# Bar / club modes; access=private is filtered client-side (the tag is kept).
VENUE_AMENITIES = {'bar', 'pub', 'biergarten', 'nightclub'}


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
    return False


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
    if 'lat' in el:
        return el['lat'], el['lon']
    return el['center']['lat'], el['center']['lon']


# Output format (TILES.md "Tile layout"). Every change here must stay readable by app versions
# already in the wild, since a cached app can meet freshly built tiles:
#  - coordinates rounded to 5 decimals (~1.1 m), plenty for distance/bearing;
#  - ways/relations carry their center as top-level lat/lon (data.js coordsOf() has always read
#    top-level lat/lon before `center`), saving the nested object;
#  - only tags the client reads (addr:postcode is never shown, so it is dropped).
COORD_DECIMALS = 5
TILE_TAGS = tuple(k for k in KEEP_TAGS if k != 'addr:postcode')


def tile_element(el):
    """Compact, client-compatible form of a collected element for writing into a tile."""
    lat, lon = point_of(el)
    tags = el['tags']
    return {
        'type': el['type'], 'id': el['id'],
        'lat': round(lat, COORD_DECIMALS), 'lon': round(lon, COORD_DECIMALS),
        'tags': {k: tags[k] for k in TILE_TAGS if k in tags},
    }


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
        els.sort(key=lambda e: (order[e['type']], e['id']))
        data = json.dumps({'elements': els}, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        with open(os.path.join(out_dir, f'{key}.json'), 'wb') as f:
            f.write(data)
        total_bytes += len(data)

    def sort_key(k):
        a, b = k.split('_')
        return int(a), int(b)

    meta = {
        'version': 1,
        'generated': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'tileSize': TILE_SIZE,
        'count': len(elements),
        'tiles': sorted(tiles, key=sort_key),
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

    n_tiles, total_bytes = write_tiles(elements, args.out)

    by_type = Counter(el['type'] for el in elements.values())
    by_kind = Counter(
        ('shop=' + el['tags']['shop']) if 'shop' in el['tags']
        else ('amenity=' + el['tags']['amenity']) if 'amenity' in el['tags']
        else 'other'
        for el in elements.values())
    print(f'elements: {len(elements)} ({", ".join(f"{k}={v}" for k, v in sorted(by_type.items()))})')
    for kind, n in by_kind.most_common():
        print(f'  {kind}: {n}')
    print(f'tiles: {n_tiles}  total bytes: {total_bytes} ({total_bytes / 1e6:.2f} MB) -> {args.out}/')
    return 0


if __name__ == '__main__':
    sys.exit(main())
