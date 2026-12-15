#!/usr/bin/env python3
"""Export extra place locations from Overture Maps Places (see TILES.md).

Overture has no opening hours, so the app shows these places as "Hours unknown", ranked after
places known to be open (data.js findOpenPlaces). build_tiles.py --extra merges them into the
tiles and drops every one that duplicates an OpenStreetMap place.

Covers NL, GB and DE (Germany), all five app modes, using Overture taxonomy names checked against release 2026-11-18.0:
  alcohol  liquor_store, beer_wine_spirits_store -> shop=alcohol;
           grocery_store / convenience_store of a known chain (or named "... wine ...") ->
           shop=supermarket / shop=convenience
  cannabis cannabis_dispensary or coffee_shop named "...coffeeshop..." (NL only, not CBD) ->
           amenity=coffeeshop
  bar      bar and its subtypes (cocktail_bar, wine_bar, ...) -> amenity=bar; pub, irish_pub,
           gastropub -> amenity=pub; beer_garden -> amenity=biergarten
  club     dance_club, nightlife_venue -> amenity=nightclub
  cigarettes tobacco_shop -> shop=tobacco (vape shops are not mapped; fuel stations are left to
           OSM, which covers them well, so gas_station is not read)
(The taxonomy has no 'supermarket' or 'night_club' category: supermarkets are grocery_store and
clubs are dance_club.)

Usage (GitHub Actions runner; needs `pip install duckdb`):
    python scripts/build_overture.py --out overture.json [--release 2026-11-18.0]

Licence: Overture Places is CDLA-Permissive-2.0; records derived from Foursquare OS Places are
Apache-2.0 (keep scripts/overture-NOTICE.txt with the data), AllThePlaces records are CC0.
"""
import argparse
import json
import re
import sys
import urllib.request

BUCKET = 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/'

# (west, south, east, north) — rows are additionally filtered by address country.
BBOXES = {
    'NL': (3.30, 50.70, 7.25, 53.60),
    'GB': (-8.70, 49.85, 1.80, 60.90),
    'DE': (5.85, 47.25, 15.05, 55.10),
}
COUNTRIES = ('NL', 'GB', 'DE')

LIQUOR_CATEGORIES = {'liquor_store': 'alcohol', 'beer_wine_spirits_store': 'alcohol'}
GROCERY_CATEGORIES = {'grocery_store': 'supermarket', 'convenience_store': 'convenience'}
CANNABIS_CATEGORIES = {'cannabis_dispensary', 'coffee_shop'}  # coffee_shop: only if named "coffeeshop"
BAR_CATEGORIES = {
    'bar': 'bar', 'cocktail_bar': 'bar', 'wine_bar': 'bar', 'beer_bar': 'bar', 'sports_bar': 'bar',
    'gay_bar': 'bar', 'dive_bar': 'bar', 'whiskey_bar': 'bar', 'champagne_bar': 'bar', 'cigar_bar': 'bar',
    'piano_bar': 'bar', 'beach_bar': 'bar', 'sake_bar': 'bar', 'hotel_bar': 'bar',
    'pub': 'pub', 'irish_pub': 'pub', 'gastropub': 'pub',
    'beer_garden': 'biergarten',
}
CLUB_CATEGORIES = {'dance_club': 'nightclub', 'nightlife_venue': 'nightclub'}
TOBACCO_CATEGORIES = {'tobacco_shop': 'tobacco'}
ALL_CATEGORIES = sorted({*LIQUOR_CATEGORIES, *GROCERY_CATEGORIES, *CANNABIS_CATEGORIES,
                         *BAR_CATEGORIES, *CLUB_CATEGORIES, *TOBACCO_CATEGORIES})

# Business registries alone (BrightQuery) list many web shops, holding companies and home offices;
# require at least one consumer-facing POI source.
POI_DATASETS = {'meta', 'Microsoft', 'Foursquare', 'AllThePlaces', 'Uberall', 'PinMeTo', 'DAC'}
MIN_CONFIDENCE = 0.6
# NL cannabis: only rows *named* "...coffeeshop..." (licensed coffeeshops are registered at their
# premises, so registry-only rows are fine here); other "dispensaries" are often CBD/grow shops.
MIN_CONFIDENCE_COFFEESHOP = 0.5

WEBSHOP_RE = re.compile(r'(\.(nl|de|com|co\.uk|uk|eu|shop|online)\b|\bonline\b|\bwebshop\b|\bgroothandel\b|'
                        r'\bwholesale\b|\bgro(ß|ss)handel\b|\bversand\b|\bimport\b|\bdistribut)', re.I)
COFFEESHOP_RE = re.compile(r'coffee\s?shop', re.I)
# Supermarket / convenience chains that sell alcohol (NL: beer and wine only; GB, DE: spirits too).
CHAIN_RE = re.compile(
    r"^(albert heijn|ah|jumbo|lidl|aldi|hoogvliet|plus|coop|co-op|the co-operative|dirk|vomar|"
    r"dekamarkt|deen|poiesz|boni|nettorama|jan linders|ekoplaza|spar|tesco|sainsbury|waitrose|"
    r"little waitrose|m&s|marks (and|&) spencer|morrisons|asda|iceland|costcutter|londis|nisa|premier|"
    r"budgens|one stop|best-?one|booths|whole foods|amazon fresh|mccoll'?s?|day-?today|mace|"
    r"centra|farmfoods|lifestyle express|food ?plus|"
    r"rewe|edeka|netto|penny|kaufland|norma|globus|tegut|nahkauf|marktkauf|famila|combi|hit|"
    r"denn'?s|alnatura|bio company|nah ?& ?gut|wasgau|feneberg|cap markt|k ?\+ ?k)(?![\w-])", re.I)
DRINKS_NAME_RE = re.compile(r"\b(wines?|off[- ]?licen[cs]e|booze|liquors?|slijterij|drank|getr(ä|ae)nke\w*|"
                            r"spirituosen|weinhandlung|sp(ä|ae)ti|sp(ä|ae)tkauf)\b", re.I)
LIQUOR_NAME_RE = re.compile(r"\b(off[- ]?licen[cs]e|liquors?|slijterij|spirituosen)\b", re.I)  # grocery row that is a liquor store
# dance_club / nightlife_venue also holds event series, promoters, dance schools and guest lists.
NOT_A_CLUB_RE = re.compile(
    r'(guest ?list|\bevents?\b|\bparty\b|\bparties\b|cruise|\bboat\b|agency|entertainment|\bltd\b|'
    r'\bbridge club\b|dancers|dance ?(school|studio|class)|dansschool|lessons|\bdj\b|tickets|promotions|'
    r'kizomba|\bsalsa\b|\btango\b|milonga|line ?danc|tanzschule|tanzstudio|veranstaltung)', re.I)
CLUB_BAR_RE = re.compile(r'\bbar\b', re.I)  # nightlife_venue rows named "... Bar" are bars
HOUSENUMBER_RE = re.compile(r'^(.*?)[,\s]+(\d+\s?[a-zA-Z]{0,2}(?:[-/]\d+[a-zA-Z]?)?)$')  # NL: 'Straat 12a'
LEADING_NUMBER_RE = re.compile(r'^(\d+[a-zA-Z]?(?:-\d+[a-zA-Z]?)?),?\s+(.+)$')  # UK: '12 High Street'


def latest_release():
    xml = urllib.request.urlopen(BUCKET + '?list-type=2&prefix=release/&delimiter=/', timeout=60).read().decode()
    releases = re.findall(r'<Prefix>release/([^/<]+)/</Prefix>', xml)
    if not releases:
        raise RuntimeError('no Overture releases listed')
    return sorted(releases)[-1]


def split_street(freeform):
    """'Marnixstraat 59' -> ('Marnixstraat', '59'); otherwise (freeform, None)."""
    if not freeform:
        return None, None
    s = freeform.strip()
    m = HOUSENUMBER_RE.match(s)
    if m and m.group(1).strip():
        return m.group(1).strip(), m.group(2).replace(' ', '')
    m = LEADING_NUMBER_RE.match(s)
    if m:
        return m.group(2).strip(), m.group(1)
    return s, None


def tidy(s):
    """Overture often has registry-style ALL CAPS street/city names."""
    if s and s.isupper():
        return s.title()
    return s


def looks_like_address(name, freeform, locality):
    """Registry rows are sometimes named after their address ("ELANDSTRAAT 'S-GRAVENHAGE")."""
    rest = name.lower()
    for part in (freeform, locality):
        if part:
            rest = rest.replace(part.lower(), ' ')
    return not any(ch.isalpha() for ch in rest)


def classify(cat, name, brand, country, conf, poi_source):
    """(tag key, tag value) for an Overture row, or None if it should not be used."""
    if country not in COUNTRIES:
        return None
    if cat in CANNABIS_CATEGORIES:
        # UK "dispensaries" are CBD shops; NL ones are mostly coffeeshops but also CBD/grow shops.
        if (country != 'NL' or not COFFEESHOP_RE.search(name) or conf < MIN_CONFIDENCE_COFFEESHOP
                or 'cbd' in name.lower()):
            return None
        return 'amenity', 'coffeeshop'
    if not poi_source or conf < MIN_CONFIDENCE or WEBSHOP_RE.search(name):
        return None
    if cat in LIQUOR_CATEGORIES:
        return 'shop', LIQUOR_CATEGORIES[cat]
    if cat in TOBACCO_CATEGORIES:
        return 'shop', TOBACCO_CATEGORIES[cat]
    if cat in GROCERY_CATEGORIES:
        if LIQUOR_NAME_RE.search(name):
            return 'shop', 'alcohol'
        if CHAIN_RE.search(brand or '') or CHAIN_RE.search(name) or DRINKS_NAME_RE.search(name):
            return 'shop', GROCERY_CATEGORIES[cat]
        return None
    if cat in BAR_CATEGORIES:
        return 'amenity', BAR_CATEGORIES[cat]
    if cat in CLUB_CATEGORIES:
        if NOT_A_CLUB_RE.search(name):
            return None
        if cat == 'nightlife_venue' and CLUB_BAR_RE.search(name):
            return 'amenity', 'bar'
        return 'amenity', CLUB_CATEGORIES[cat]
    return None


def to_element(row):
    """Convert one Overture row (dict, see QUERY) into an Overpass-shaped element, or None.

    row keys: id, name, brand, category, confidence, status, country, freeform, locality,
    postcode, lat, lon, datasets (list of source dataset names).
    """
    # Store-locator style names: 'Gall & Gall | S-Gravenhage | Dijkstraat 102' -> 'Gall & Gall'
    name = (row.get('name') or '').split('|')[0].strip()
    if name and looks_like_address(name, row.get('freeform'), row.get('locality')):
        name = (row.get('brand') or '').strip()
    if not name or row.get('lat') is None or row.get('lon') is None:
        return None
    if row.get('status') not in (None, 'open'):
        return None
    poi_source = bool(POI_DATASETS.intersection(row.get('datasets') or ()))
    kv = classify(row.get('category'), name, row.get('brand'), row.get('country'),
                  row.get('confidence') or 0, poi_source)
    if not kv:
        return None
    tags = {kv[0]: kv[1], 'name': name}
    if row.get('brand'):
        tags['brand'] = row['brand']
    street, number = split_street(row.get('freeform'))
    if street:
        tags['addr:street'] = tidy(street)
    if number:
        tags['addr:housenumber'] = number
    if row.get('postcode'):
        tags['addr:postcode'] = row['postcode']
    if row.get('locality'):
        tags['addr:city'] = tidy(row['locality'])
    tags['source'] = 'overture'
    return {
        'type': 'overture',
        'id': row['id'],
        'lat': round(float(row['lat']), 6),
        'lon': round(float(row['lon']), 6),
        'tags': tags,
    }


QUERY = """
SELECT
  id,
  names.primary AS name,
  brand.names.primary AS brand,
  taxonomy.primary AS category,
  confidence,
  operating_status AS status,
  addresses[1].country AS country,
  addresses[1].freeform AS freeform,
  addresses[1].locality AS locality,
  addresses[1].postcode AS postcode,
  (bbox.ymin + bbox.ymax) / 2 AS lat,
  (bbox.xmin + bbox.xmax) / 2 AS lon,
  [s.dataset FOR s IN sources] AS datasets
FROM read_parquet('{source}', hive_partitioning=1)
WHERE bbox.xmin BETWEEN {w} AND {e} AND bbox.ymin BETWEEN {s} AND {n}
  AND taxonomy.primary IN ({cats})
"""
S3_SOURCE = 's3://overturemaps-us-west-2/release/{release}/theme=places/type=place/*'


def fetch_rows(release, source=None):
    import duckdb  # only needed on the runner
    con = duckdb.connect()
    if source is None:
        con.sql("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
        source = S3_SOURCE.format(release=release)
    cats = ', '.join(f"'{c}'" for c in ALL_CATEGORIES)
    for w, s, e, n in BBOXES.values():
        cur = con.execute(QUERY.format(source=source, w=w, s=s, e=e, n=n, cats=cats))
        cols = [d[0] for d in cur.description]
        for values in cur.fetchall():
            yield dict(zip(cols, values))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', required=True, help='output JSON file ({"release", "elements": [...]})')
    ap.add_argument('--release', help='Overture release, e.g. 2026-11-18.0 (default: latest)')
    ap.add_argument('--parquet', help='read local parquet file(s) (glob) instead of S3 (testing)')
    args = ap.parse_args(argv)
    release = args.release or ('local' if args.parquet else latest_release())
    rows = 0
    out = []
    seen = set()
    for row in fetch_rows(release, args.parquet):
        rows += 1
        el = to_element(row)
        if el and el['id'] not in seen:  # the NL and DE boxes overlap
            seen.add(el['id'])
            out.append(el)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump({'release': release, 'elements': out}, f, separators=(',', ':'), ensure_ascii=False)
    kinds = {}
    for el in out:
        k = el['tags'].get('shop') or el['tags'].get('amenity')
        kinds[k] = kinds.get(k, 0) + 1
    print(f'overture {release}: {rows} candidate rows -> {len(out)} elements {kinds} -> {args.out}', file=sys.stderr)
    return 0 if out else 1


if __name__ == '__main__':
    sys.exit(main())
