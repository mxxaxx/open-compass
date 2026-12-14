"""Tests for scripts/build_tiles.py.  Run: python -m unittest tests/test_build_tiles.py
Needs `pip install osmium`. If osmium-tool is on PATH, also checks the tags-filter pre-step
used in .github/workflows/deploy.yml.
"""
import importlib.util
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

    def test_extra_overture_merge(self):
        extra = os.path.join(self.tmp, 'overture.json')
        ov = lambda i, lat, lon, **tags: {'type': 'overture', 'id': i, 'lat': lat, 'lon': lon,
                                          'tags': {**tags, 'source': 'overture'}}
        els = [
            # duplicate by name of OSM node 1 ('Slijterij' at 52.3702, 4.8952), ~45 m away
            ov('ov-dup-name', 52.3706, 4.8952, shop='alcohol', name='Slijterij'),
            # different name but same kind (liquor) within 25 m -> duplicate
            ov('ov-dup-near', 52.37030, 4.8952, shop='alcohol', name='Something Else'),
            # supermarket 15 m from the OSM slijterij: different kind, different name -> kept
            ov('ov-super', 52.37015, 4.8952, shop='supermarket', name='Albert Heijn'),
            # new place: kept, unknown tags dropped, postcode dropped in the tile, 5-decimal coords
            ov('ov-new', 52.0801234, 4.3101234, shop='alcohol', name='Wijnhuis', phone='x',
               **{'addr:postcode': '1234 AB', 'addr:city': 'Den Haag'}),
            # same name as ov-new, ~15 m away -> duplicate within the extras
            ov('ov-new-2', 52.0802, 4.3102, shop='alcohol', name='Wijnhuis'),
            # bar near OSM nightclub node 13 (52.34, 4.54): other kind, other name -> kept
            ov('ov-bar', 52.34005, 4.54, amenity='bar', name='Ov Bar'),
            # pub 20 m from OSM pub node 11 'The Crown' -> duplicate (same kind)
            ov('ov-pub', 51.52018, -0.11, amenity='pub', name='Crown & Anchor'),
            # not something the tiles include -> ignored
            ov('ov-cafe', 52.1, 4.1, amenity='cafe', name='Cafe'),
            # malformed -> ignored
            {'type': 'overture', 'id': 'bad'},
        ]
        with open(extra, 'w') as f:
            json.dump({'release': 'x', 'elements': els}, f)
        missing = os.path.join(self.tmp, 'missing.json')
        bad = os.path.join(self.tmp, 'bad.json')
        with open(bad, 'w') as f:
            f.write('{"elements": 5}')
        self.assertEqual(build_tiles.main(['--out', self.out, '--extra', extra, '--extra', missing,
                                           '--extra', bad, self.osm]), 0)
        meta, tiles = self.load()
        got = {(e['type'], e['id']): (k, e) for k, lst in tiles.items() for e in lst}
        added = {('overture', 'ov-new'), ('overture', 'ov-super'), ('overture', 'ov-bar')}
        self.assertEqual(set(got), EXPECTED | added)
        self.assertEqual(meta['count'], len(EXPECTED) + len(added))
        k, e = got[('overture', 'ov-new')]
        self.assertEqual(k, '208_17')
        self.assertEqual(e, {'type': 'overture', 'id': 'ov-new', 'lat': 52.08012, 'lon': 4.31012,
                             'tags': {'name': 'Wijnhuis', 'shop': 'alcohol', 'addr:city': 'Den Haag',
                                      'source': 'overture'}})
        # OSM elements come first in a tile and never carry `source`.
        k1 = got[('node', 1)][0]
        self.assertEqual(tiles[k1][0]['type'], 'node')
        self.assertNotIn('source', got[('node', 1)][1]['tags'])

    def test_name_tokens(self):
        t = build_tiles.name_tokens
        self.assertEqual(t({'name': 'Gall & Gall | S-Gravenhage | De Stede 11'}), {'gall'})
        self.assertTrue(t({'name': 'Coffeeshop Dizzy Duck Downtown'}) & t({'name': 'Dizzy Duck'}))
        self.assertFalse(t({'name': 'Majestic Wine Notting Hill'}) & t({'name': 'Oddbins'}))
        self.assertTrue(t({'name': 'Cafe De Boemel'}) & t({'name': 'De Boemel'}))
        self.assertEqual(t({'name': 'Bar'}), {'bar'})  # only stopwords -> keep them

    def test_kind_of(self):
        k = build_tiles.kind_of
        self.assertEqual(k({'shop': 'alcohol'}), 'liquor')
        self.assertEqual(k({'shop': 'wine'}), 'liquor')
        self.assertEqual(k({'shop': 'supermarket'}), 'grocery')
        self.assertEqual(k({'amenity': 'coffeeshop'}), 'cannabis')
        self.assertEqual(k({'amenity': 'pub'}), 'bar')
        self.assertEqual(k({'amenity': 'biergarten'}), 'bar')
        self.assertEqual(k({'amenity': 'nightclub'}), 'club')


class OvertureTest(unittest.TestCase):
    def row(self, **kw):
        r = {'id': 'ov1', 'name': 'Slijterij Weber', 'brand': None, 'category': 'liquor_store',
             'confidence': 0.95, 'status': 'open', 'country': 'NL', 'freeform': 'S.LOHMANPLEIN 39',
             'locality': "'S-GRAVENHAGE", 'postcode': '2555 AA', 'lat': 52.0612345678, 'lon': 4.2512345678,
             'datasets': ['meta', 'Overture']}
        r.update(kw)
        return r

    def test_alcohol(self):
        import build_overture
        e = build_overture.to_element(self.row())
        self.assertEqual(e, {'type': 'overture', 'id': 'ov1', 'lat': 52.061235, 'lon': 4.251235, 'tags': {
            'shop': 'alcohol', 'name': 'Slijterij Weber', 'addr:street': 'S.Lohmanplein',
            'addr:housenumber': '39', 'addr:postcode': '2555 AA', 'addr:city': "'S-Gravenhage",
            'source': 'overture'}})
        self.assertTrue(build_tiles.included(e['tags']))

    def test_all_modes(self):
        import build_overture
        te = build_overture.to_element

        def kv(**kw):
            e = te(self.row(**kw))
            if e is None:
                return None
            self.assertTrue(build_tiles.included(e['tags']), kw)
            return next((k, v) for k, v in e['tags'].items() if k in ('shop', 'amenity'))

        # alcohol
        self.assertEqual(kv(category='beer_wine_spirits_store', name='Drankenhandel X'), ('shop', 'alcohol'))
        self.assertEqual(kv(category='grocery_store', name='Albert Heijn', brand='Albert Heijn'), ('shop', 'supermarket'))
        self.assertEqual(kv(category='grocery_store', name='Tesco Express', country='GB'), ('shop', 'supermarket'))
        self.assertEqual(kv(category='convenience_store', name="Sainsbury's Local", country='GB'), ('shop', 'convenience'))
        self.assertEqual(kv(category='convenience_store', name="Lord's Food & Wine", country='GB'), ('shop', 'convenience'))
        self.assertEqual(kv(category='grocery_store', name='Supermarkt & Slijterij Tina'), ('shop', 'alcohol'))
        self.assertIsNone(kv(category='grocery_store', name='Toko Oriental'))  # unknown grocer: may not sell alcohol
        self.assertIsNone(kv(category='grocery_store', name='Dirk-Jan Kaasspecialist'))  # not the Dirk chain
        # cannabis
        self.assertEqual(kv(category='coffee_shop', name='Coffeeshop Fly'), ('amenity', 'coffeeshop'))
        self.assertIsNone(kv(category='coffee_shop', name='Starbucks'))
        # bar
        self.assertEqual(kv(category='cocktail_bar', name='Ov Bar', country='GB'), ('amenity', 'bar'))
        self.assertEqual(kv(category='pub', name='The Crown', country='GB'), ('amenity', 'pub'))
        self.assertEqual(kv(category='gastropub', name='Gastropub X'), ('amenity', 'pub'))
        self.assertEqual(kv(category='beer_garden', name='Biergarten'), ('amenity', 'biergarten'))
        self.assertIsNone(kv(category='hookah_bar', name='Shisha'))
        # club
        self.assertEqual(kv(category='dance_club', name='Club Seven'), ('amenity', 'nightclub'))
        self.assertEqual(kv(category='nightlife_venue', name='Fabric', country='GB'), ('amenity', 'nightclub'))
        self.assertEqual(kv(category='nightlife_venue', name='Flash Bar', country='GB'), ('amenity', 'bar'))
        self.assertIsNone(kv(category='dance_club', name='Mayfair clubs London Guestlist', country='GB'))
        self.assertIsNone(kv(category='dance_club', name='Exilio - Queer Latin Party', country='GB'))

    def test_filters(self):
        import build_overture
        te = build_overture.to_element
        self.assertIsNone(te(self.row(confidence=0.5)))
        self.assertIsNone(te(self.row(datasets=['BrightQuery', 'Overture'])))  # registry only
        self.assertIsNone(te(self.row(name='Bier-land.nl')))  # web shop
        self.assertIsNone(te(self.row(status='permanently_closed')))
        self.assertIsNone(te(self.row(category='hardware_store')))
        self.assertIsNone(te(self.row(country='BE')))
        self.assertIsNone(te(self.row(category='pub', country='BE')))
        self.assertEqual(te(self.row(country='GB'))['tags']['shop'], 'alcohol')
        # cannabis: NL only, must be named "...coffeeshop..." (registry-only source is fine then)
        cs = te(self.row(category='cannabis_dispensary', name='Coffeeshop Nebula', confidence=0.5,
                         datasets=['BrightQuery', 'Overture']))
        self.assertEqual(cs['tags']['amenity'], 'coffeeshop')
        self.assertIsNone(te(self.row(category='cannabis_dispensary', name='BlueWhite Studio', confidence=0.99)))
        self.assertEqual(te(self.row(name='Gall & Gall | S-Gravenhage | De Stede 11'))['tags']['name'], 'Gall & Gall')
        self.assertIsNone(te(self.row(category='cannabis_dispensary', name='Coffeeshop X', country='GB')))
        self.assertIsNone(te(self.row(category='cannabis_dispensary', name='CBD Coffeeshop', confidence=0.9)))
        # registry rows named after their address use the brand, or are dropped without one
        named = te(self.row(name="ELANDSTRAAT 'S-GRAVENHAGE", brand='Gall & Gall', freeform='ELANDSTRAAT'))
        self.assertEqual(named['tags']['name'], 'Gall & Gall')
        self.assertIsNone(te(self.row(name="ELANDSTRAAT 'S-GRAVENHAGE", freeform='ELANDSTRAAT')))

    def test_categories_cover_all_modes(self):
        import build_overture
        cats = set(build_overture.ALL_CATEGORIES)
        for c in ('liquor_store', 'beer_wine_spirits_store', 'grocery_store', 'convenience_store',
                  'cannabis_dispensary', 'bar', 'pub', 'beer_garden', 'dance_club'):
            self.assertIn(c, cats)
        self.assertIn("taxonomy.primary IN ({cats})", build_overture.QUERY)

    def test_split_street(self):
        import build_overture
        self.assertEqual(build_overture.split_street('Marnixstraat 59'), ('Marnixstraat', '59'))
        self.assertEqual(build_overture.split_street('Herenstraat 8C'), ('Herenstraat', '8C'))
        self.assertEqual(build_overture.split_street('Bosschestraat, 63'), ('Bosschestraat', '63'))
        self.assertEqual(build_overture.split_street('12 High Street'), ('High Street', '12'))
        self.assertEqual(build_overture.split_street('264 Earls Ct. Rd.'), ('Earls Ct. Rd.', '264'))
        self.assertEqual(build_overture.split_street('Unit 3, The Arcade'), ('Unit 3, The Arcade', None))

    @unittest.skipUnless(importlib.util.find_spec('duckdb') and importlib.util.find_spec('pyarrow'),
                         'duckdb / pyarrow not installed')
    def test_query_on_local_parquet(self):
        # Same column layout as Overture Places parquet (only the columns QUERY reads).
        import duckdb
        import build_overture
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        path = os.path.join(tmp, 'p.parquet')
        duckdb.sql(f"""COPY (SELECT * FROM (VALUES
            ('a', {{'primary': 'Gall & Gall'}}, {{'names': {{'primary': 'Gall & Gall'}}}},
             {{'primary': 'liquor_store', 'hierarchy': ['shopping']}}, 0.9, 'open',
             [{{'country': 'NL', 'freeform': 'Elandstraat 160', 'locality': 'Den Haag', 'postcode': '2513 GV'}}],
             {{'xmin': 4.29, 'xmax': 4.29, 'ymin': 52.08, 'ymax': 52.08}}, [{{'dataset': 'meta'}}]),
            ('b', {{'primary': 'The Crown'}}, NULL, {{'primary': 'pub', 'hierarchy': ['food_and_drink']}}, 0.9, 'open',
             [{{'country': 'GB', 'freeform': '1 High St', 'locality': 'London', 'postcode': NULL}}],
             {{'xmin': -0.1, 'xmax': -0.1, 'ymin': 51.5, 'ymax': 51.5}}, [{{'dataset': 'Foursquare'}}]),
            ('c', {{'primary': 'Bakker'}}, NULL, {{'primary': 'bakery', 'hierarchy': ['food']}}, 0.9, 'open',
             [{{'country': 'NL', 'freeform': NULL, 'locality': NULL, 'postcode': NULL}}],
             {{'xmin': 4.3, 'xmax': 4.3, 'ymin': 52.1, 'ymax': 52.1}}, [{{'dataset': 'meta'}}])
            ) t(id, names, brand, taxonomy, confidence, operating_status, addresses, bbox, sources))
            TO '{path}' (FORMAT parquet)""")
        out = os.path.join(tmp, 'o.json')
        self.assertEqual(build_overture.main(['--out', out, '--parquet', path]), 0)
        with open(out) as f:
            els = json.load(f)['elements']
        self.assertEqual(sorted((e['id'], e['tags'].get('shop') or e['tags'].get('amenity')) for e in els),
                         [('a', 'alcohol'), ('b', 'pub')])



if __name__ == '__main__':
    unittest.main()
