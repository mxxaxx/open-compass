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


class RelationScanner(osmium.SimpleHandler):
    """Pass 1: find candidate multipolygon relations and the ways they reference."""

    def __init__(self):
        super().__init__()
        self.relations = {}  # id -> (tags, [way ids], [node ids])
        self.needed_ways = set()

    def relation(self, r):
        if r.tags.get('type') != 'multipolygon':
            return
        tags = tags_dict(r.tags)
        if not included(tags):
            return
        ways = [m.ref for m in r.members if m.type == 'w']
        nodes = [m.ref for m in r.members if m.type == 'n']
        self.relations[r.id] = (tags, ways, nodes)
        self.needed_ways.update(ways)


class Collector(osmium.SimpleHandler):
    """Pass 2 (with node locations): collect nodes, ways and member-way bboxes."""

    def __init__(self, needed_ways, needed_nodes, out):
        super().__init__()
        self.needed_ways = needed_ways
        self.needed_nodes = needed_nodes
        self.out = out  # dict (type, id) -> element
        self.way_bbox = {}  # way id -> (minlat, minlon, maxlat, maxlon)
        self.node_loc = {}  # node id -> (lat, lon) for relation node members
        self.bad_locations = 0

    def node(self, n):
        if n.id in self.needed_nodes and n.location.valid():
            self.node_loc[n.id] = (n.location.lat, n.location.lon)
        if not n.tags:
            return
        tags = tags_dict(n.tags)
        if not included(tags) or not n.location.valid():
            return
        lat, lon = round(n.location.lat, 6), round(n.location.lon, 6)
        self.out[('node', n.id)] = {
            'type': 'node', 'id': n.id, 'lat': lat, 'lon': lon, 'tags': keep_tags(tags),
        }

    def way(self, w):
        want_center = False
        tags = None
        if w.tags:
            tags = tags_dict(w.tags)
            want_center = included(tags)
        if not want_center and w.id not in self.needed_ways:
            return
        pts = []
        for nd in w.nodes:
            loc = nd.location
            if loc.valid():
                pts.append((nd.ref, loc.lat, loc.lon))
            else:
                self.bad_locations += 1
        if not pts:
            return
        if w.id in self.needed_ways:
            lats = [p[1] for p in pts]
            lons = [p[2] for p in pts]
            self.way_bbox[w.id] = (min(lats), min(lons), max(lats), max(lons))
        if want_center:
            # Centroid of the distinct node locations (closed ways repeat the first node).
            seen = {}
            for ref, lat, lon in pts:
                seen[ref] = (lat, lon)
            lat = sum(p[0] for p in seen.values()) / len(seen)
            lon = sum(p[1] for p in seen.values()) / len(seen)
            self.out[('way', w.id)] = {
                'type': 'way', 'id': w.id,
                'center': {'lat': round(lat, 6), 'lon': round(lon, 6)},
                'tags': keep_tags(tags),
            }


def process_file(path, out, index):
    scanner = RelationScanner()
    scanner.apply_file(path)
    needed_nodes = set()
    for _tags, _ways, nodes in scanner.relations.values():
        needed_nodes.update(nodes)
    coll = Collector(scanner.needed_ways, needed_nodes, out)
    coll.apply_file(path, locations=True, idx=index)
    missing_rel = 0
    for rid, (tags, ways, nodes) in scanner.relations.items():
        boxes = [coll.way_bbox[w] for w in ways if w in coll.way_bbox]
        boxes += [(la, lo, la, lo) for la, lo in (coll.node_loc[n] for n in nodes if n in coll.node_loc)]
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
    return coll.bad_locations, missing_rel


def point_of(el):
    if el['type'] == 'node':
        return el['lat'], el['lon']
    return el['center']['lat'], el['center']['lon']


def write_tiles(elements, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    # Remove stale tiles from a previous run.
    for name in os.listdir(out_dir):
        if name.endswith('.json'):
            os.remove(os.path.join(out_dir, name))
    tiles = defaultdict(list)
    for el in elements.values():
        tiles[tile_key(*point_of(el))].append(el)
    order = {'node': 0, 'way': 1, 'relation': 2}
    total_bytes = 0
    for key, els in tiles.items():
        els.sort(key=lambda e: (order[e['type']], e['id']))
        data = json.dumps({'elements': els}, separators=(',', ':'), ensure_ascii=False)
        with open(os.path.join(out_dir, f'{key}.json'), 'w', encoding='utf-8') as f:
            f.write(data)
        total_bytes += len(data.encode('utf-8'))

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
