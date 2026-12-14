"""Tests for scripts/build_tiles.py.  Run: python -m unittest tests/test_build_tiles.py
Needs `pip install osmium`. If osmium-tool is on PATH, also checks the tags-filter pre-step
used in .github/workflows/deploy.yml.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import build_tiles  # noqa: E402

# Same expressions as the workflow's `osmium tags-filter` step.
FILTER_EXPRS = [
    'nwr/shop=alcohol,wine,beverages,supermarket,convenience,cannabis,newsagent,kiosk,deli',
    'nwr/amenity=coffeeshop,bar,pub,biergarten,nightclub', 'nwr/cannabis', 'nwr/cannabis:recreational', 'nwr/drink:spirits',
]


def node(i, lat, lon, **tags):
    t = ''.join(f'<tag k="{k.replace("__", ":")}" v="{v}"/>' for k, v in tags.items())
    return f'<node id="{i}" version="1" lat="{lat}" lon="{lon}">{t}</node>'


def way(i, refs, **tags):
    nds = ''.join(f'<nd ref="{r}"/>' for r in refs)
    t = ''.join(f'<tag k="{k.replace("__", ":")}" v="{v}"/>' for k, v in tags.items())
    return f'<way id="{i}" version="1">{nds}{t}</way>'


OSM = '\n'.join([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<osm version="0.6" generator="test">',
    # included nodes
    node(1, 52.3702, 4.8952, shop='alcohol', name='Slijterij', fixme='drop me', website='x'),
    node(2, 51.5074, -0.1278, shop='supermarket', name='Tesco', brand='Tesco',
         opening_hours='Mo-Su 06:00-23:00', addr__city='London'),          # negative lon
    node(3, 51.5, -0.12, shop='newsagent', drink__beer='yes'),              # UK small with drink
    node(4, 52.0, 5.0, shop='hardware', drink__spirits='only'),             # any shop w/ spirits
    node(5, 52.1, 4.3, amenity='coffeeshop', name='Coffeeshop'),
    node(6, 52.2, 4.4, cannabis='retail'),
    node(7, 52.25, 4.45, cannabis__recreational='only'),
    node(8, 52.3, 4.5, shop='cannabis'),
    node(9, 52.31, 4.51, shop='convenience', alcohol='yes'),
    node(10, 52.32, 4.52, amenity='bar', name='Bar', opening_hours='Fr-Sa 22:00-05:00', access='private', wifi='yes'),
    node(11, 51.52, -0.11, amenity='pub', name='The Crown'),
    node(12, 52.33, 4.53, amenity='biergarten'),
    node(13, 52.34, 4.54, amenity='nightclub', name='Club'),
    node(14, 52.1234567, -1.7654321, shop='alcohol', addr__street='High St', addr__housenumber='1',
         addr__postcode='SW1A 1AA', addr__city='Town'),                      # rounding; postcode dropped
    # excluded nodes
    node(20, 52.0, 4.0, shop='supermarket', alcohol='no'),
    node(21, 52.0, 4.0, shop='newsagent'),
    node(22, 52.0, 4.0, shop='kiosk', drink__beer='no'),
    node(23, 52.0, 4.0, drink__spirits='yes'),                               # no shop
    node(24, 52.0, 4.0, shop='bakery'),
    node(25, 52.0, 4.0, cannabis='no'),
    node(26, 52.0, 4.0, cannabis__recreational='retail'),
    node(27, 52.0, 4.0, amenity='cafe'),
    node(28, 52.0, 4.0, amenity='restaurant', access='private'),
    # untagged geometry nodes for ways (square around 52.5/4.5 and 51.0/-1.0)
    node(100, 52.4, 4.4), node(101, 52.4, 4.6), node(102, 52.6, 4.6), node(103, 52.6, 4.4),
    node(110, 50.9, -1.1), node(111, 50.9, -0.9), node(112, 51.1, -0.9), node(113, 51.1, -1.1),
    # relation outer ring (centre 53.05, 6.05) split over two ways
    node(120, 53.0, 6.0), node(121, 53.0, 6.1), node(122, 53.1, 6.1), node(123, 53.1, 6.0),
    # included ways (closed, first node repeated)
    way(200, [100, 101, 102, 103, 100], shop='supermarket', name='AH'),
    way(201, [110, 111, 112, 113, 110], shop='wine'),                        # UK, negative lon
    # excluded way
    way(202, [100, 101, 102], shop='beverages', alcohol='no'),
    # multipolygon member ways (untagged)
    way(210, [120, 121, 122]), way(211, [122, 123, 120]),
    '<relation id="300" version="1"><member type="way" ref="210" role="outer"/>'
    '<member type="way" ref="211" role="outer"/>'
    '<tag k="type" v="multipolygon"/><tag k="shop" v="alcohol"/><tag k="name" v="Big"/></relation>',
    # non-multipolygon relation: excluded
    '<relation id="301" version="1"><member type="way" ref="210" role=""/>'
    '<tag k="type" v="site"/><tag k="shop" v="alcohol"/></relation>',
    '</osm>',
])

EXPECTED = {('node', i) for i in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14)} | {('way', 200), ('way', 201), ('relation', 300)}


class BuildTilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.osm = os.path.join(self.tmp, 'in.osm')
        with open(self.osm, 'w') as f:
            f.write(OSM)
        self.out = os.path.join(self.tmp, 'tiles')

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def load(self):
        with open(os.path.join(self.out, 'meta.json')) as f:
            meta = json.load(f)
        tiles = {}
        for key in meta['tiles']:
            with open(os.path.join(self.out, f'{key}.json')) as f:
                tiles[key] = json.load(f)['elements']
        return meta, tiles

    def check(self, meta, tiles):
        self.assertEqual(meta['version'], 1)
        self.assertEqual(meta['tileSize'], 0.25)
        self.assertRegex(meta['generated'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
        els = {(e['type'], e['id']): (k, e) for k, lst in tiles.items() for e in lst}
        self.assertEqual(set(els), EXPECTED)
        self.assertEqual(meta['count'], len(EXPECTED))
        self.assertEqual(sorted(os.listdir(self.out)), sorted(['meta.json'] + [f'{k}.json' for k in meta['tiles']]))

        k, n1 = els[('node', 1)]
        self.assertEqual(k, '209_19')
        self.assertEqual(n1, {'type': 'node', 'id': 1, 'lat': 52.3702, 'lon': 4.8952,
                              'tags': {'shop': 'alcohol', 'name': 'Slijterij'}})
        k, n2 = els[('node', 2)]
        self.assertEqual(k, '206_-1')  # floor(51.5074/0.25)=206, floor(-0.1278/0.25)=-1
        self.assertEqual(n2['tags'], {'shop': 'supermarket', 'name': 'Tesco', 'brand': 'Tesco',
                                      'opening_hours': 'Mo-Su 06:00-23:00', 'addr:city': 'London'})
        _k, n10 = els[('node', 10)]
        self.assertEqual(n10['tags'], {'amenity': 'bar', 'name': 'Bar', 'opening_hours': 'Fr-Sa 22:00-05:00',
                                       'access': 'private'})  # access kept, wifi dropped
        self.assertEqual(els[('node', 13)][1]['tags'], {'amenity': 'nightclub', 'name': 'Club'})
        k, n14 = els[('node', 14)]
        self.assertEqual((n14['lat'], n14['lon']), (52.12346, -1.76543))  # 5 decimals
        self.assertEqual(n14['tags'], {'shop': 'alcohol', 'addr:street': 'High St', 'addr:housenumber': '1',
                                       'addr:city': 'Town'})  # addr:postcode is not used by the client
        self.assertEqual(k, '208_-8')
        # ways/relations: center as top-level lat/lon (read by every data.js version's coordsOf)
        k, w = els[('way', 200)]
        self.assertEqual(w, {'type': 'way', 'id': 200, 'lat': 52.5, 'lon': 4.5,
                             'tags': {'shop': 'supermarket', 'name': 'AH'}})
        self.assertEqual(k, '210_18')
        k, w = els[('way', 201)]
        self.assertEqual((w['lat'], w['lon']), (51.0, -1.0))
        self.assertNotIn('center', w)
        self.assertEqual(k, '204_-4')
        k, r = els[('relation', 300)]
        self.assertEqual((r['lat'], r['lon']), (53.05, 6.05))
        self.assertEqual(r['tags'], {'shop': 'alcohol', 'name': 'Big'})  # 'type' dropped
        # minified
        with open(os.path.join(self.out, '209_19.json')) as f:
            self.assertNotIn(' ', f.read().replace('Slijterij', ''))

    def test_tile_element_compat(self):
        # Old-style collected element (center object, 6+ decimals, postcode) -> compact tile form.
        el = {'type': 'way', 'id': 7, 'center': {'lat': 52.2499996, 'lon': -0.1234561},
              'tags': {'shop': 'wine', 'addr:postcode': '1234 AB', 'addr:city': 'X'}}
        self.assertEqual(build_tiles.tile_element(el), {
            'type': 'way', 'id': 7, 'lat': 52.25, 'lon': -0.12346, 'tags': {'shop': 'wine', 'addr:city': 'X'}})
        # The tile is chosen from the rounded point, so the point is always inside its tile.
        out = os.path.join(self.tmp, 't')
        build_tiles.write_tiles({('way', 7): el}, out)
        self.assertEqual(sorted(os.listdir(out)), ['209_-1.json', 'meta.json'])

    def test_osm_xml(self):
        os.makedirs(self.out)
        open(os.path.join(self.out, 'stale_1.json'), 'w').close()  # must be removed
        self.assertEqual(build_tiles.main(['--out', self.out, self.osm]), 0)
        self.check(*self.load())

    def test_dedupe_multiple_inputs(self):
        self.assertEqual(build_tiles.main(['--out', self.out, self.osm, self.osm]), 0)
        meta, tiles = self.load()
        self.check(meta, tiles)

    @unittest.skipUnless(shutil.which('osmium'), 'osmium-tool not installed')
    def test_with_tags_filter_pbf(self):
        pbf = os.path.join(self.tmp, 'in.osm.pbf')
        filtered = os.path.join(self.tmp, 'filtered.osm.pbf')
        subprocess.run(['osmium', 'cat', self.osm, '-o', pbf], check=True)
        subprocess.run(['osmium', 'tags-filter', pbf, *FILTER_EXPRS, '-o', filtered], check=True)
        self.assertEqual(build_tiles.main(['--out', self.out, filtered]), 0)
        self.check(*self.load())


if __name__ == '__main__':
    unittest.main()
