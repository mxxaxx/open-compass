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
    'nwr/shop=alcohol,wine,beverages,supermarket,convenience,cannabis,newsagent,kiosk,deli,tobacco',
    'nwr/amenity=coffeeshop,bar,pub,biergarten,nightclub,fuel,vending_machine', 'nwr/cannabis',
    'nwr/cannabis:recreational', 'nwr/drink:spirits', 'nwr/tobacco', 'nwr/brand=Primera,AKO,Ako',
]


def client_has_cigarettes():
    """data.js gained the cigarettes mode together with these tiles; until a checkout's data.js has it,
    the client comparisons below leave that mode out."""
    with open(os.path.join(ROOT, 'data.js'), encoding='utf-8') as f:
        return 'cigarettes' in f.read()


# Tag combinations around the cigarettes mode, for the data.js comparisons.
CIG_AXES = {
    'shop': [None, 'tobacco', 'newsagent', 'kiosk', 'convenience', 'supermarket', 'alcohol', 'wine', 'books',
             'gift', 'deli'],
    'amenity': [None, 'fuel', 'vending_machine', 'bar'],
    'tobacco': [None, 'yes', 'only', 'retail', 'no'],
    'vending': [None, 'cigarettes', 'drinks;tobacco', 'drinks', 'cigarettes_papers'],
    'brand': [None, 'Primera', 'ako', 'Shell', 'Tesco'],
    'alcohol': [None, 'no'],
}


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
    # cigarettes mode only (no alcohol)
    node(20, 52.0, 4.0, shop='supermarket', alcohol='no'),
    node(21, 52.0, 4.0, shop='newsagent'),
    node(22, 52.0, 4.0, shop='kiosk', drink__beer='no'),
    node(30, 52.05, 4.05, shop='tobacco', name='Tabak', vending='cigarettes'),   # vending dropped (no machine)
    node(31, 52.06, 4.06, shop='books', brand='Primera', name='Primera Centrum'),
    node(32, 52.07, 4.07, amenity='fuel', name='Shell', brand='Shell'),
    node(33, 52.08, 4.08, amenity='vending_machine', vending='drinks; cigarettes', operator='x'),
    node(34, 52.09, 4.09, shop='gift', tobacco='retail'),
    # excluded nodes
    node(40, 52.0, 4.0, shop='tobacco', tobacco='no'),
    node(41, 52.0, 4.0, amenity='fuel', tobacco='no'),
    node(42, 52.0, 4.0, amenity='vending_machine', vending='cigarettes_papers;drinks'),
    node(43, 52.0, 4.0, brand='Primera'),                                    # no shop
    node(44, 52.0, 4.0, shop='gift', tobacco='no'),
    node(45, 52.0, 4.0, shop='books', brand='Bruna'),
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

EXPECTED = {('node', i) for i in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 20, 21, 22, 30, 31, 32, 33, 34)} | {('way', 200), ('way', 201), ('relation', 300)}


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
        files = [n for n in os.listdir(self.out) if os.path.isfile(os.path.join(self.out, n))]
        self.assertEqual(sorted(files), sorted(['meta.json'] + [f'{k}.json' for k in meta['tiles']]))
        self.check_mode_tiles(meta, tiles)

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
        self.assertEqual(els[('node', 30)][1]['tags'], {'shop': 'tobacco', 'name': 'Tabak', 'vending': 'cigarettes'})
        self.assertEqual(els[('node', 33)][1]['tags'], {'amenity': 'vending_machine', 'vending': 'drinks; cigarettes'})
        self.assertEqual(els[('node', 34)][1]['tags'], {'shop': 'gift', 'tobacco': 'retail'})
        # minified
        with open(os.path.join(self.out, '209_19.json')) as f:
            self.assertNotIn(' ', f.read().replace('Slijterij', ''))

    def check_mode_tiles(self, meta, tiles):
        """tiles/<mode>/<key>.json: exactly the all-mode tile's elements usable in that mode."""
        self.assertEqual(sorted(meta['modes']), sorted(build_tiles.MODE_NAMES))
        by_mode = {}
        for mode, keys in meta['modes'].items():
            mdir = os.path.join(self.out, mode)
            self.assertEqual(sorted(os.listdir(mdir)), sorted(f'{k}.json' for k in keys))
            self.assertTrue(set(keys) <= set(meta['tiles']))
            for key in keys:
                with open(os.path.join(mdir, f'{key}.json')) as f:
                    els = json.load(f)['elements']
                self.assertTrue(els)
                want = [build_tiles.mode_element(e, mode) for e in tiles[key] if mode in build_tiles.modes_of(e['tags'])]
                self.assertEqual(els, [e for e in want if e is not None])
                by_mode.setdefault(mode, set()).update((e['type'], e['id']) for e in els)
        # Every element is in at least one mode (but the access=private bar, which no mode shows),
        # and keys without mode elements are not listed.
        self.assertEqual(set().union(*by_mode.values()), EXPECTED - {('node', 10)})
        self.assertEqual(by_mode['cannabis'], {('node', i) for i in (5, 6, 7, 8)})
        self.assertEqual(by_mode['bar'], {('node', i) for i in (11, 12)})
        self.assertEqual(by_mode['club'], {('node', 13)})
        self.assertEqual(by_mode['alcohol'], {('node', i) for i in (1, 2, 3, 4, 9, 14)}
                         | {('way', 200), ('way', 201), ('relation', 300)})
        self.assertEqual(by_mode['cigarettes'], {('node', i) for i in (1, 2, 3, 9, 14, 20, 21, 22, 30, 31, 32, 33, 34)}
                         | {('way', 200), ('relation', 300)})
        # Slim cigarette elements: the matching tags, brand kept even next to a name.
        tile = {(e['type'], e['id']): e for k in meta['modes']['cigarettes']
                for e in json.load(open(os.path.join(self.out, 'cigarettes', f'{k}.json')))['elements']}
        self.assertEqual(tile[('node', 30)]['tags'], {'shop': 'tobacco', 'name': 'Tabak'})
        self.assertEqual(tile[('node', 31)]['tags'], {'shop': 'books', 'brand': 'Primera', 'name': 'Primera Centrum'})
        self.assertEqual(tile[('node', 32)]['tags'], {'amenity': 'fuel', 'brand': 'Shell', 'name': 'Shell'})
        self.assertEqual(tile[('node', 33)]['tags'], {'amenity': 'vending_machine', 'vending': 'drinks; cigarettes'})
        self.assertEqual(tile[('node', 2)]['tags'], {
            'shop': 'supermarket', 'brand': 'Tesco', 'name': 'Tesco', 'opening_hours': 'Mo-Su 06:00-23:00',
            'addr:city': 'London'})

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_modes_of_covers_client_filter(self):
        """Per-mode tiles must hold everything data.js matchesQuery() selects, in every variant."""
        import itertools
        axes = {
            'shop': [None, 'alcohol', 'wine', 'beverages', 'supermarket', 'convenience', 'newsagent',
                     'kiosk', 'deli', 'hardware', 'cannabis'],
            'amenity': [None, 'bar', 'pub', 'biergarten', 'nightclub', 'coffeeshop', 'cafe'],
            'alcohol': [None, 'no', 'yes'],
            'drink:spirits': [None, 'yes', 'only', 'no'],
            'drink:beer': [None, 'yes', 'retail'],
            'cannabis': [None, 'yes', 'only', 'no'],
            'cannabis:recreational': [None, 'only', 'retail'],
            'access': [None, 'private'],
        }
        combos = [{k: v for k, v in zip(axes, vals) if v is not None} for vals in itertools.product(*axes.values())]
        cig = client_has_cigarettes()
        if cig:
            combos += [{k: v for k, v in zip(CIG_AXES, vals) if v is not None}
                       for vals in itertools.product(*CIG_AXES.values())]
        script = (
            "import('./data.js').then(({ matchesQuery }) => {"
            " const [combos, cig] = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
            " const V = { alcohol: ['base', 'uk', 'nl-spirits'], cannabis: ['base'], bar: ['base'], club: ['base'] };"
            " if (cig) V.cigarettes = ['base', 'nl'];"
            " console.log(JSON.stringify(combos.map((t) => Object.keys(V)"
            "   .filter((m) => V[m].some((v) => matchesQuery(t, m, v))))));"
            "});")
        res = subprocess.run(['node', '-e', script], input=json.dumps([combos, cig]), cwd=ROOT,
                             capture_output=True, text=True, check=True)
        client = json.loads(res.stdout)
        self.assertEqual(len(client), len(combos))
        for tags, modes in zip(combos, client):
            mine = set(build_tiles.modes_of(tags))
            if not cig:
                mine.discard('cigarettes')
            if not build_tiles.included(tags) or not mine:
                self.assertEqual(modes, [], tags)
                continue
            self.assertTrue(set(modes) <= mine, (tags, modes, mine))
            # Tight: only bar/club keep access=private elements the client drops.
            extra = mine - set(modes)
            self.assertTrue(not extra or (tags.get('access') == 'private' and extra <= {'bar', 'club'}),
                            (tags, modes, mine))

    def test_mode_element_tags(self):
        el = {'type': 'node', 'id': 1, 'lat': 52.0, 'lon': 4.0, 'tags': {
            'shop': 'supermarket', 'amenity': 'pub', 'alcohol': 'yes', 'drink:beer': 'yes', 'drink:spirits': 'no',
            'cannabis': 'no', 'access': 'customers', 'name': 'N', 'brand': 'B', 'opening_hours': '24/7',
            'addr:city': 'C'}}
        common = {'name': 'N', 'opening_hours': '24/7', 'addr:city': 'C'}
        self.assertEqual(build_tiles.mode_element(el, 'alcohol')['tags'],
                         {'shop': 'supermarket', 'drink:spirits': 'no', **common})
        self.assertEqual(build_tiles.mode_element(el, 'bar'), {**el, 'tags': {'amenity': 'pub', **common}})
        ov = {'type': 'overture', 'id': 'x', 'lat': 52.0, 'lon': 4.0,
              'tags': {'amenity': 'nightclub', 'brand': 'B', 'source': 'overture'}}
        self.assertEqual(build_tiles.mode_element(ov, 'club')['tags'], {'amenity': 'nightclub', 'brand': 'B'})
        self.assertIsNone(build_tiles.mode_element({**ov, 'tags': {'amenity': 'bar', 'access': 'private'}}, 'bar'))
        self.assertIsNone(build_tiles.mode_element({**el, 'tags': {'shop': 'wine', 'alcohol': 'no'}}, 'alcohol'))
        self.assertIsNone(build_tiles.mode_element(
            {**el, 'tags': {'amenity': 'coffeeshop', 'cannabis:cbd': 'only'}}, 'cannabis'))

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_mode_element_same_places(self):
        """data.js toPlaces() on a per-mode tile element == on the all-mode element, in every mode/variant."""
        import itertools
        import random
        axes = {
            'shop': [None, 'alcohol', 'wine', 'beverages', 'supermarket', 'convenience', 'newsagent',
                     'kiosk', 'deli', 'hardware', 'cannabis'],
            'amenity': [None, 'bar', 'pub', 'biergarten', 'nightclub', 'coffeeshop', 'cafe', 'fuel'],
            'alcohol': [None, 'no', 'yes'],
            'drink:spirits': [None, 'yes', 'only', 'no'],
            'drink:beer': [None, 'yes', 'no'],
            'drink:wine': [None, 'retail'],
            'cannabis': [None, 'yes', 'no'],
            'cannabis:recreational': [None, 'only', 'no', 'retail'],
            'cannabis:cbd': [None, 'only', 'yes'],
            'access': [None, 'private', 'yes'],
            'name': [None, 'N'],
            'brand': [None, 'B'],
            'source': [None, 'overture', 'other'],
        }
        rnd = random.Random(1)
        combos = rnd.sample(list(itertools.product(*axes.values())), 6000)
        pts = [(52.37, 4.9), (51.5, -0.12), (52.52, 13.4)]  # NL, UK, DE
        cases = []
        for i, vals in enumerate(combos):
            tags = {k: v for k, v in zip(axes, vals) if v is not None}
            tags.update({'opening_hours': 'Mo-Su 10:00-20:00', 'addr:street': 'S', 'addr:city': 'C'})
            if not build_tiles.included(tags):
                continue
            lat, lon = pts[i % 3]
            el = {'type': rnd.choice(['node', 'overture']), 'id': i, 'lat': lat + 0.001, 'lon': lon, 'tags': tags}
            for mode in build_tiles.modes_of(tags):
                cases.append([mode, lat, lon, el, build_tiles.mode_element(el, mode)])
        if client_has_cigarettes():
            cig_axes = {**CIG_AXES, 'name': [None, 'N', 'Primera Centrum'], 'access': [None, 'private'],
                        'source': [None, 'overture']}
            for i, vals in enumerate(rnd.sample(list(itertools.product(*cig_axes.values())), 6000), 10 ** 6):
                tags = {k: v for k, v in zip(cig_axes, vals) if v is not None}
                tags.update({'opening_hours': 'Mo-Su 10:00-20:00', 'addr:street': 'S', 'addr:city': 'C'})
                if 'cigarettes' not in build_tiles.modes_of(tags):
                    continue
                lat, lon = pts[i % 3]
                el = {'type': rnd.choice(['node', 'overture']), 'id': i, 'lat': lat + 0.001, 'lon': lon, 'tags': tags}
                cases.append(['cigarettes', lat, lon, el, build_tiles.mode_element(el, 'cigarettes')])
        else:
            cases = [c for c in cases if c[0] != 'cigarettes']
        script = (
            "import('./data.js').then(({ toPlaces }) => {"
            " const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
            " const run = (els, mode, lat, lon, spiritsOnly) => JSON.stringify("
            "   toPlaces(els, { lat, lon, mode, spiritsOnly, now: new Date(0) }));"
            " const bad = cases.filter(([mode, lat, lon, el, slim]) => [false, true].some((s) =>"
            "   run([el], mode, lat, lon, s) !== run(slim ? [slim] : [], mode, lat, lon, s)));"
            " console.log(JSON.stringify({ n: cases.length, bad: bad.slice(0, 5) }));"
            "});")
        res = subprocess.run(['node', '-e', script], input=json.dumps(cases), cwd=ROOT,
                             capture_output=True, text=True, check=True)
        out = json.loads(res.stdout)
        self.assertGreater(out['n'], 1000)
        self.assertEqual(out['bad'], [])

    def test_mode_tiles_replace_stale(self):
        out = os.path.join(self.tmp, 't')
        os.makedirs(os.path.join(out, 'club'))
        open(os.path.join(out, 'club', '1_1.json'), 'w').close()  # stale: must be removed
        el = {'type': 'node', 'id': 1, 'lat': 52.37, 'lon': 4.9, 'tags': {'amenity': 'pub'}}
        build_tiles.write_tiles({('node', 1): el}, out)
        with open(os.path.join(out, 'meta.json')) as f:
            meta = json.load(f)
        self.assertEqual(meta['modes'], {'alcohol': [], 'cannabis': [], 'bar': ['209_19'], 'club': [],
                                         'cigarettes': []})
        self.assertEqual(os.listdir(os.path.join(out, 'club')), [])
        self.assertEqual(os.listdir(os.path.join(out, 'bar')), ['209_19.json'])

    def test_tile_element_compat(self):
        # Old-style collected element (center object, 6+ decimals, postcode) -> compact tile form.
        el = {'type': 'way', 'id': 7, 'center': {'lat': 52.2499996, 'lon': -0.1234561},
              'tags': {'shop': 'wine', 'addr:postcode': '1234 AB', 'addr:city': 'X'}}
        self.assertEqual(build_tiles.tile_element(el), {
            'type': 'way', 'id': 7, 'lat': 52.25, 'lon': -0.12346, 'tags': {'shop': 'wine', 'addr:city': 'X'}})
        # The tile is chosen from the rounded point, so the point is always inside its tile.
        out = os.path.join(self.tmp, 't')
        build_tiles.write_tiles({('way', 7): el}, out)
        self.assertEqual(sorted(os.listdir(out)), ['209_-1.json', 'alcohol', 'bar', 'cannabis', 'cigarettes', 'club', 'meta.json'])
        self.assertEqual(os.listdir(os.path.join(out, 'alcohol')), ['209_-1.json'])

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
            # tobacco shop 15 m from the OSM slijterij: different kind -> kept
            ov('ov-tabak', 52.37015, 4.8953, shop='tobacco', name='Tabakshop'),
            # tobacco shop 20 m from OSM tobacco node 30, other name: same kind -> duplicate
            ov('ov-tabak-dup', 52.05018, 4.05, shop='tobacco', name='Sigarenmagazijn'),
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
        added = {('overture', 'ov-new'), ('overture', 'ov-super'), ('overture', 'ov-bar'), ('overture', 'ov-tabak')}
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
        self.assertEqual(k({'shop': 'tobacco'}), 'tobacco')
        self.assertEqual(k({'shop': 'newsagent', 'brand': 'AKO'}), 'tobacco')
        self.assertEqual(k({'amenity': 'fuel'}), 'fuel')
        self.assertEqual(k({'amenity': 'fuel', 'shop': 'convenience'}), 'grocery')  # unchanged
        self.assertEqual(k({'amenity': 'vending_machine', 'vending': 'cigarettes'}), 'vending')

    def test_cigarettes_mode(self):
        inc, modes, slim = build_tiles.included, build_tiles.modes_of, build_tiles._cigarette_tags
        cig = lambda **t: 'cigarettes' in modes(t)
        # A-F
        self.assertTrue(cig(shop='tobacco'))
        self.assertTrue(cig(shop='gift', tobacco='yes') and cig(shop='books', tobacco='only'))
        self.assertTrue(cig(shop='variety_store', tobacco='retail'))
        self.assertTrue(cig(amenity='vending_machine', vending='cigarettes'))
        for s in ('newsagent', 'kiosk', 'convenience', 'supermarket', 'alcohol'):
            self.assertTrue(cig(shop=s), s)
        self.assertTrue(cig(amenity='fuel'))
        self.assertTrue(cig(shop='books', brand='Primera') and cig(shop='newsagent', brand='ako'))
        self.assertTrue(cig(shop='books', brand='AKO'))
        # not candidates
        self.assertFalse(cig(shop='wine') or cig(shop='beverages') or cig(shop='deli') or cig(shop='bakery'))
        self.assertFalse(cig(tobacco='yes'))                 # no shop
        self.assertFalse(cig(brand='Primera'))               # no shop
        self.assertFalse(cig(shop='books', brand='Primera Plus'))
        self.assertFalse(cig(amenity='vending_machine'))
        self.assertFalse(cig(amenity='vending_machine', vending='drinks'))
        # tobacco=no wins over everything
        for t in ({'shop': 'tobacco'}, {'shop': 'supermarket'}, {'amenity': 'fuel'},
                  {'shop': 'books', 'brand': 'Primera'}, {'amenity': 'vending_machine', 'vending': 'cigarettes'}):
            no = {**t, 'tobacco': 'no'}
            self.assertNotIn('cigarettes', modes(no), no)
            self.assertIsNone(slim(no), no)
        self.assertFalse(inc({'amenity': 'fuel', 'tobacco': 'no'}))
        self.assertTrue(inc({'shop': 'supermarket', 'tobacco': 'no'}))  # still an alcohol candidate
        self.assertEqual(modes({'shop': 'supermarket', 'tobacco': 'no'}), ['alcohol'])
        self.assertEqual(modes({'shop': 'alcohol'}), ['alcohol', 'cigarettes'])
        self.assertEqual(modes({'shop': 'tobacco'}), ['cigarettes'])
        # vending regex: whole ';'-separated values, optional spaces
        vend = lambda v: cig(amenity='vending_machine', vending=v)
        for v in ('cigarettes', 'tobacco', 'drinks;cigarettes', 'cigarettes;drinks', 'a; tobacco ;b', ' cigarettes'):
            self.assertTrue(vend(v), v)
        for v in ('cigarettes_papers', 'e-cigarettes', 'drinks', 'tobacco_pipes;drinks', 'Cigarettes', ''):
            self.assertFalse(vend(v), v)
        # mode tags
        self.assertEqual(slim({'shop': 'tobacco', 'tobacco': 'only', 'name': 'T', 'vending': 'cigarettes',
                               'alcohol': 'yes'}), {'shop': 'tobacco', 'tobacco': 'only'})
        self.assertEqual(slim({'amenity': 'vending_machine', 'vending': 'cigarettes', 'brand': 'X'}),
                         {'amenity': 'vending_machine', 'brand': 'X', 'vending': 'cigarettes'})
        self.assertEqual(slim({'amenity': 'fuel', 'shop': 'convenience', 'brand': 'Esso', 'drink:spirits': 'yes'}),
                         {'shop': 'convenience', 'amenity': 'fuel', 'brand': 'Esso'})
        self.assertIsNone(slim({'shop': 'wine'}))
        el = {'type': 'overture', 'id': 'x', 'lat': 52.0, 'lon': 4.0, 'tags': {
            'shop': 'newsagent', 'brand': 'Primera', 'name': 'Primera Utrecht', 'opening_hours': '24/7',
            'addr:postcode': '1', 'source': 'overture'}}
        self.assertEqual(build_tiles.mode_element(el, 'cigarettes')['tags'], {
            'shop': 'newsagent', 'brand': 'Primera', 'name': 'Primera Utrecht', 'opening_hours': '24/7'})


class GermanyTest(unittest.TestCase):
    """Germany is a third input extract (deploy.yml); its places land in all-mode and per-mode tiles."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_german_extract_tiles(self):
        de = os.path.join(self.tmp, 'germany.osm')
        nl = os.path.join(self.tmp, 'netherlands.osm')
        with open(de, 'w', encoding='utf-8') as f:
            f.write('\n'.join([
                '<?xml version="1.0" encoding="UTF-8"?>', '<osm version="0.6" generator="test">',
                node(901, 52.52, 13.405, shop='supermarket', name='REWE', opening_hours='Mo-Sa 07:00-22:00'),
                node(902, 52.5201, 13.4, shop='kiosk', name='Späti', drink__beer='yes'),
                node(903, 48.137, 11.575, amenity='biergarten', name='Biergarten'),
                node(904, 52.51, 13.45, amenity='nightclub', name='Club'),
                node(905, 50.776, 6.084, shop='beverages', name='Getränkemarkt'),   # Aachen
                node(906, 51.37, 6.17, amenity='pub', name='Grenzkneipe'),           # Venlo: in both extracts
                node(907, 52.0, 13.0, shop='kiosk', name='Kiosk'),                   # no drink tags: cigarettes only
                node(908, 52.0, 13.0, shop='bakery', name='Bäcker'),                 # excluded
                node(909, 52.53, 13.41, amenity='vending_machine', vending='cigarettes'),
                '</osm>']))
        with open(nl, 'w', encoding='utf-8') as f:
            f.write('\n'.join([
                '<?xml version="1.0" encoding="UTF-8"?>', '<osm version="0.6" generator="test">',
                node(906, 51.37, 6.17, amenity='pub', name='Grenzkneipe'),
                '</osm>']))
        out = os.path.join(self.tmp, 'tiles')
        self.assertEqual(build_tiles.main(['--out', out, nl, de]), 0)
        with open(os.path.join(out, 'meta.json')) as f:
            meta = json.load(f)
        self.assertEqual(meta['count'], 8)  # 906 deduped across extracts, 908 excluded
        ber, muc = build_tiles.tile_key(52.52, 13.405), build_tiles.tile_key(48.137, 11.575)
        self.assertEqual((ber, muc), ('210_53', '192_46'))
        self.assertIn(ber, meta['tiles'])
        self.assertIn(muc, meta['tiles'])
        with open(os.path.join(out, 'alcohol', f'{ber}.json')) as f:
            self.assertEqual(sorted(e['tags']['name'] for e in json.load(f)['elements']), ['REWE', 'Späti'])
        self.assertEqual(meta['modes']['bar'], sorted(
            [muc, build_tiles.tile_key(51.37, 6.17)], key=lambda k: tuple(map(int, k.split('_')))))
        self.assertEqual(meta['modes']['club'], [ber])
        self.assertEqual(meta['modes']['cannabis'], [])
        self.assertEqual(meta['modes']['cigarettes'], sorted(
            {ber, build_tiles.tile_key(52.0, 13.0), build_tiles.tile_key(52.53, 13.41)},  # not the Getränkemarkt
            key=lambda k: tuple(map(int, k.split('_')))))

    def test_workflow_builds_germany(self):
        with open(os.path.join(ROOT, '.github', 'workflows', 'deploy.yml'), encoding='utf-8') as f:
            wf = f.read()
        self.assertEqual(wf.count('for r in netherlands united-kingdom germany; do'), 2)  # download + filter
        self.assertIn('"$RUNNER_TEMP/filtered/germany.osm.pbf"', wf)
        self.assertIn('Free disk space', wf)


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
        # Germany
        self.assertEqual(kv(category='grocery_store', name='REWE City', country='DE'), ('shop', 'supermarket'))
        self.assertEqual(kv(category='grocery_store', name='EDEKA Müller', country='DE'), ('shop', 'supermarket'))
        self.assertEqual(kv(category='convenience_store', name='Späti am Kotti', country='DE'), ('shop', 'convenience'))
        self.assertEqual(kv(category='grocery_store', name='Getränke Hoffmann', country='DE'), ('shop', 'supermarket'))
        self.assertEqual(kv(category='grocery_store', name='Spirituosen Schmidt', country='DE'), ('shop', 'alcohol'))
        self.assertIsNone(kv(category='grocery_store', name='Asia Markt', country='DE'))
        self.assertEqual(kv(category='beer_garden', name='Augustiner Keller', country='DE'), ('amenity', 'biergarten'))
        self.assertEqual(kv(category='dance_club', name='Tresor', country='DE'), ('amenity', 'nightclub'))
        self.assertIsNone(kv(category='dance_club', name='Tanzschule Krause', country='DE'))
        self.assertIsNone(kv(category='coffee_shop', name='Coffeeshop Berlin', country='DE'))  # no coffeeshops in DE
        self.assertIsNone(kv(category='liquor_store', name='weinversand.de', country='DE'))  # web shop
        # cigarettes
        for c in ('NL', 'GB', 'DE'):
            self.assertEqual(kv(category='tobacco_shop', name='Tabak & Pers', country=c), ('shop', 'tobacco'))
        self.assertIsNone(kv(category='vape_shop', name='Vape City'))
        self.assertIsNone(kv(category='gas_station', name='Shell'))
        self.assertIsNone(kv(category='tobacco_shop', name='Tabak', confidence=0.3))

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
                  'cannabis_dispensary', 'bar', 'pub', 'beer_garden', 'dance_club', 'tobacco_shop'):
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
