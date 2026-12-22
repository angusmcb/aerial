"""Build src/app/tiled-captures.json: older satellite captures uploaded to OAM
cut into tiles (DigitalGlobe's open data, 2011-2019), each listed so the
viewer shows it as one image: one card, one outline, one mosaic.

Run from the repository root, in a Python environment with shapely 2.2,
numpy and Pillow:

    python3 scripts/tiled_captures.py [items.jsonl]

items.jsonl (optional) is OAM's STAC collection, one item per line as
scripts/digitalglobe_captures.py reads it; without it the collection is
downloaded (about 22,000 items, a few minutes). Outlines come from each
tile's small preview (the edge worker's cached TiTiler render), so a rerun
is quick; so does each capture's card picture, public/tiled/<id>.webp. Names are looked up once (OSM Nominatim, one request a second)
and kept in scripts/tiled-captures-names.json: edit that file to rename a
capture, then rerun. Captures not worth showing go in
scripts/tiled-captures-exclude.json, with the reason: the viewer hides
their tiles altogether. Black-and-white captures (one band) are left out
the same way without being listed.
"""
import collections, concurrent.futures, io, json, math, re, sys, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path

import numpy as np
import shapely as geo
from PIL import Image

STAC = 'https://api.imagery.hotosm.org/stac'
PREVIEW = 'https://edge.angusmcb.com/titiler'
OUT = Path('src/app/tiled-captures.json')
NAMES = Path('scripts/tiled-captures-names.json')
EXCLUDE = Path('scripts/tiled-captures-exclude.json')  # {capture id: why}: hidden in the viewer
THUMBS = Path('public/tiled')  # one picture per capture, for its card
UA = {'User-Agent': 'oam-viewer tiled-captures build script'}
SIZE = 256  # preview pixels per tile: ~35 m for DigitalGlobe's 9 km tiles

CAT = re.compile(r'(?<![0-9A-Za-z])(10[1-6]0[0-9A-F]{12}|104A[0-9A-F]{12}|B[0-9A-F]{15})(?![0-9A-Za-z])')
DG = re.compile(r'digital\s*-?globe|maxar|worldview|geoeye|quickbird|vantor', re.I)
SENSORS = {'1010': 'QuickBird', '1020': 'WorldView-1', '1030': 'WorldView-2', '1040': 'WorldView-3', '104A': 'WorldView-3', '1050': 'GeoEye-1'}


def get(url, data=None, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={**UA, **({'Content-Type': 'application/json'} if data else {})})
            with urllib.request.urlopen(req, timeout=120) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code < 500 or i == tries - 1:
                raise
            time.sleep(2 * (i + 1))
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(2 * (i + 1))


def download_items():
    url, rows = f'{STAC}/collections/openaerialmap/items?limit=1000', []
    while url:
        d = json.loads(get(url))
        rows += [{'id': f['id'], 'bbox': f.get('bbox'), 'p': f['properties'], 'assets': {k: v.get('href') for k, v in f.get('assets', {}).items()}} for f in d['features']]
        url = next((l['href'] for l in d['links'] if l['rel'] == 'next'), None)
        print(len(rows), 'items', file=sys.stderr)
    return rows


def date(p):
    return (p.get('datetime') or p.get('start_datetime') or '')[:10]


def credit(p):
    return ' '.join((x.get('name') or '') + ' ' + (x.get('description') or '') for x in p.get('providers') or [])


def upload(r):
    return re.sub(r'/\d+/[^/]*$', '', (r['assets'].get('visual') or '').replace('http://', 'https://'))


def key(r):
    """What a tile shares with the rest of its capture: the catalog ID, or
    (no ID) its upload and its title less the tile's row and column."""
    p, t = r['p'], r['p'].get('title') or ''
    m = CAT.search(t)
    if m:
        return m.group(1)
    if not DG.search(credit(p) + ' ' + t):
        return None
    s = re.sub(r'\.(tif|TIF)$', '', t)
    s = re.sub(r'[_-]?R\d+C\d+', '', s)
    s = re.sub(r'-\d+$', '', s)
    return f'{upload(r)}|{s}'


def touches(a, b, s=0.001):
    return a[0] <= b[2] + s and b[0] <= a[2] + s and a[1] <= b[3] + s and b[1] <= a[3] + s


def tile_sets(rows):
    """Touching tiles at one resolution (2%) with one key; copies of one
    image (every tile the same box) are not tiles and are left out."""
    by = collections.defaultdict(list)
    for r in rows:
        k = key(r)
        if k and r['bbox']:
            by[k].append(r)
    out = []
    for k, run in by.items():
        root = list(range(len(run)))

        def find(i):
            while root[i] != i:
                root[i] = root[root[i]]
                i = root[i]
            return i

        for i in range(len(run)):
            for j in range(i + 1, len(run)):
                a, b = run[i]['p'].get('gsd'), run[j]['p'].get('gsd')
                if (not a or not b or abs(a / b - 1) < 0.02) and touches(run[i]['bbox'], run[j]['bbox']):
                    root[find(i)] = find(j)
        groups = collections.defaultdict(list)
        for i, r in enumerate(run):
            groups[find(i)].append(r)
        for g in groups.values():
            if len(g) > 1 and len({tuple(round(x, 4) for x in r['bbox']) for r in g}) > 1:
                out.append((k, sorted(g, key=lambda r: r['id'])))
    return out


# ---------- outlines ----------
merc_y = lambda lat: math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
lat_of = lambda y: math.degrees(2 * math.atan(math.exp(y)) - math.pi / 2)


TITILER = 'https://tiles.imagery.hotosm.org/raster'


def stretch_of(members):
    """For files that aren't 8-bit (WorldView-1's 16-bit panchromatic), one
    stretch for the whole set: the median 2nd and 98th percentiles of up to
    eight tiles spread through it. TiTiler would otherwise squeeze 11-bit
    values into 0-7. None for 8-bit files."""
    first = f"{TITILER}/collections/openaerialmap/items/{members[0]['id']}"
    if json.loads(get(f'{first}/info?assets=visual'))['visual'].get('dtype') == 'uint8':
        return None
    lows, highs = collections.defaultdict(list), collections.defaultdict(list)
    for r in members[:: max(1, len(members) // 8)][:8]:
        try:
            st = json.loads(get(f"{TITILER}/collections/openaerialmap/items/{r['id']}/statistics?assets=visual&max_size=256&nodata=0&p=2&p=98"))
        except urllib.error.HTTPError:
            continue
        for k, b in st.items():
            if b.get('percentile_2') is not None:
                lows[k].append(b['percentile_2'])
                highs[k].append(b['percentile_98'])
    med = lambda v: sorted(v)[len(v) // 2]
    return ''.join(f'&rescale={round(med(lows[k]))},{round(med(highs[k]))}' for k in lows)


def black_and_white(members):
    """Why a capture is left out unasked: one band (panchromatic, as all of
    WorldView-1 and some GeoEye-1 uploads), so black and white. None if colour."""
    for r in members[:3]:
        try:
            info = json.loads(get(f"{TITILER}/collections/openaerialmap/items/{r['id']}/info?assets=visual"))['visual']
        except urllib.error.HTTPError:
            continue
        return 'black and white (one panchromatic band)' if info.get('count') == 1 else None
    return None


def flood(on, dark):
    """Pixels to clear: the empty ones and the `dark` ones joined to them
    or to the image's border."""
    h, w = on.shape
    gone = ~on
    stack = [(y, x) for y in range(h) for x in (0, w - 1)] + [(y, x) for x in range(w) for y in (0, h - 1)]
    stack += list(zip(*np.nonzero(~on)))
    seen = np.zeros_like(on)
    while stack:
        y, x = stack.pop()
        if seen[y, x]:
            continue
        seen[y, x] = True
        if on[y, x] and not dark[y, x]:
            continue
        gone[y, x] = True
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            yy, xx = y + dy, x + dx
            if 0 <= yy < h and 0 <= xx < w and not seen[yy, xx]:
                stack.append((yy, xx))
    return gone


def tile_mask(r, extra=None):
    """(outline mask, bbox, picture pixels) of a tile: its preview, warped to
    Web Mercator so it fills the bbox. The outline mask leaves out the empty
    surround and the almost-black collar (<= 8) joined to it; the picture also
    loses the dark rim (<= 28) there, as the viewer's edge cleaner does. Not
    the outline: dark sea along an edge is as dark as the rim, and cut sea
    out of St John's outline."""
    url = f"{PREVIEW}/collections/openaerialmap/items/{r['id']}/preview.png?assets=visual&nodata=0&max_size={SIZE}&dst_crs=EPSG:3857{extra or ''}"
    try:
        data = get(url)
    except urllib.error.HTTPError:
        try:  # more than three bands (near-infrared, alpha): the first three
            data = get(url + '&expression=b1%3Bb2%3Bb3')  # this TiTiler ignores bidx
        except urllib.error.HTTPError as e:
            print(f"  {r['id']}: no preview ({e.code}), its box instead", file=sys.stderr)
            return np.ones((1, 1), dtype=bool), r['bbox'], None
    im = np.asarray(Image.open(io.BytesIO(data)).convert('RGBA'))
    on = im[..., 3] > 0
    # 16-bit files (stretched) mark empty pixels exactly; only 8-bit JPEG
    # ones have the near-black collar and rim.
    bright = im[..., :3].max(axis=2)
    none = np.zeros_like(on)
    collar = flood(on, bright <= 8 if extra is None else none)
    rim = flood(on, bright <= 28 if extra is None else none)
    im = im.copy()
    im[rim, 3] = 0
    return ~collar, r['bbox'], im


def polygon_of(mask, bbox, _im=None):
    """Rows of pixels as boxes in Web Mercator, unioned."""
    w, s, e, n = bbox
    x0, x1, y0, y1 = math.radians(w), math.radians(e), merc_y(s), merc_y(n)
    h, wd = mask.shape
    boxes = []
    for y in range(h):
        row = np.concatenate(([0], mask[y].astype(np.int8), [0]))
        d = np.diff(row)
        top, bottom = y1 - (y1 - y0) * y / h, y1 - (y1 - y0) * (y + 1) / h
        for a, b in zip(np.nonzero(d == 1)[0], np.nonzero(d == -1)[0]):
            boxes.append(geo.box(x0 + (x1 - x0) * a / wd, bottom, x0 + (x1 - x0) * b / wd, top))
    return geo.union_all(boxes) if boxes else None


def thumbnail(tiles, path, size=512):
    """The tiles' previews pasted into one Web Mercator image of the whole
    capture, at most `size` px: its card's picture, and its placeholder on
    the map until the mosaic's tiles arrive. WebP, edges transparent.
    Returns the lon/lat box it covers exactly, or None."""
    tiles = [t for t in tiles if t[2] is not None]
    if not tiles:
        return None
    x0 = min(math.radians(b[0]) for _, b, _ in tiles); x1 = max(math.radians(b[2]) for _, b, _ in tiles)
    y0 = min(merc_y(b[1]) for _, b, _ in tiles); y1 = max(merc_y(b[3]) for _, b, _ in tiles)
    k = size / max(x1 - x0, y1 - y0)
    canvas = Image.new('RGBA', (max(1, round((x1 - x0) * k)), max(1, round((y1 - y0) * k))))
    for _, (w, s, e, n), im in tiles:
        box = (round((math.radians(w) - x0) * k), round((y1 - merc_y(n)) * k), round((math.radians(e) - x0) * k), round((y1 - merc_y(s)) * k))
        # A pixel larger each way, so neighbouring tiles overlap rather than
        # leaving a hairline where their antialiased edges meet.
        piece = Image.fromarray(im).resize((max(1, box[2] - box[0] + 2), max(1, box[3] - box[1] + 2)), Image.LANCZOS)
        canvas.alpha_composite(piece, (max(0, box[0] - 1), max(0, box[1] - 1)))
    path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(path, 'WEBP', quality=72, method=6)
    W, H = canvas.size
    return [round(math.degrees(x0), 6), round(lat_of(y1 - H / k), 6), round(math.degrees(x0 + W / k), 6), round(lat_of(y1), 6)]


def outline(members, thumb_path=None):
    extra = stretch_of(members)
    with concurrent.futures.ThreadPoolExecutor(8) as pool:
        tiles = list(pool.map(lambda r: tile_mask(r, extra), members))
    picture = thumbnail(tiles, thumb_path) if thumb_path else None
    parts = [polygon_of(*m) for m in tiles]
    parts = [p for p in parts if p is not None and not p.is_empty]
    if not parts:
        return None, None
    px = max((math.radians(r['bbox'][2] - r['bbox'][0]) / SIZE) for r in members)  # one preview pixel
    # Close the gaps between tiles; then each separate piece, without holes
    # or crumbs (under 0.5% of the capture), as the simplest shape that fits.
    g = geo.union_all(parts).buffer(2 * px, join_style='mitre').buffer(-2 * px, join_style='mitre')
    total = g.area
    pieces = [geo.Polygon(p.exterior) for p in getattr(g, 'geoms', [g]) if p.area > max(50 * px * px, 0.005 * total)]
    polys = [simplest(p, px) for p in pieces]
    return (geo.MultiPolygon(polys) if polys else None), picture


def simplest(p, px, slack=0.04):
    """A satellite strip is a quadrilateral, so a piece that nearly fills its
    convex hull (90%) becomes the polygon of fewest sides around the hull
    adding at most `slack` of its area: usually 4. Others (an L of tiles)
    keep their shape, simplified hard (a few hundred metres)."""
    hull = p.convex_hull
    if p.area < 0.9 * hull.area:
        return geo.Polygon(p.simplify(6 * px).exterior)
    return fewest_sides(hull, slack * hull.area)


def fewest_sides(hull, budget):
    """Around a convex polygon, drop edges one at a time, cheapest first:
    an edge goes by extending its neighbours to meet, which adds the
    triangle between them. Stops at 4 sides, or when the next would take
    the area added past `budget`."""
    pts = [np.array(c) for c in hull.exterior.coords[:-1]]
    if hull.exterior.is_ccw is False:
        pts.reverse()
    added = 0.0
    while len(pts) > 4:
        best = None
        n = len(pts)
        for i in range(n):
            a, b, c, d = pts[i - 1], pts[i], pts[(i + 1) % n], pts[(i + 2) % n]
            u, v = b - a, c - d  # the neighbours, pointing at the edge b-c
            den = u[0] * v[1] - u[1] * v[0]
            if abs(den) < 1e-18:
                continue
            t = ((c[0] - a[0]) * v[1] - (c[1] - a[1]) * v[0]) / den
            if t < 1:  # the neighbours meet behind b: no triangle outside
                continue
            x = a + t * u
            cost = abs((c[0] - b[0]) * (x[1] - b[1]) - (c[1] - b[1]) * (x[0] - b[0])) / 2
            if best is None or cost < best[0]:
                best = (cost, i, x)
        if best is None or added + best[0] > budget:
            break
        cost, i, x = best
        added += cost
        n = len(pts)
        pts[i] = x
        del pts[(i + 1) % n]
    return geo.Polygon(pts)


def to_lonlat(g):
    def ring(c):
        return [[round(math.degrees(x), 4), round(lat_of(y), 4)] for x, y in c.coords]
    return [[ring(p.exterior), *[ring(i) for i in p.interiors]] for p in g.geoms]


def area_m2(g):
    """Ground area of a Web Mercator geometry (radians), scaled per polygon at its latitude."""
    R = 6_378_137
    return sum(p.area * R * R * math.cos(math.radians(lat_of(p.centroid.y))) ** 2 for p in g.geoms)


# ---------- names ----------
EVENTS = [  # (first day, last day, [w, s, e, n], name): DigitalGlobe's open data releases
    ('2015-04-25', '2015-06-30', [80, 26, 89, 31], 'Nepal earthquake'),
    ('2016-09-28', '2016-10-31', [-80, 15, -68, 27], 'Hurricane Matthew'),
    ('2017-08-25', '2017-09-05', [-100, 26, -92, 32], 'Hurricane Harvey'),
    ('2017-09-05', '2017-09-20', [-83, 15, -60, 30], 'Hurricane Irma'),
    ('2018-12-01', '2019-06-30', [-105, 36, -88, 46], 'Midwest floods'),
]


def event_of(day, bbox, titles):
    for t in titles:
        m = re.search(r'Hurricane \w+|midwest[- ]floods|earthquake', t, re.I)
        if m:
            s = m.group(0).replace('-', ' ')
            return 'Midwest floods' if s.lower().startswith('midwest') else s[0].upper() + s[1:]
    cx, cy = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
    for a, b, (w, s, e, n), name in EVENTS:
        if a <= day <= b and w <= cx <= e and s <= cy <= n:
            return name
    return None


def place_of(lon, lat):
    q = urllib.parse.urlencode({'lat': lat, 'lon': lon, 'format': 'jsonv2', 'zoom': 10, 'accept-language': 'en'})
    a = json.loads(get(f'https://nominatim.openstreetmap.org/reverse?{q}')).get('address', {})
    time.sleep(1.1)
    local = next((a[k] for k in ('island', 'city', 'town', 'county', 'municipality', 'state_district', 'region') if a.get(k)), None)
    big = a.get('state') if a.get('country_code') == 'us' else a.get('country')
    return ', '.join(x for x in (local, big) if x) or None


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else None
    rows = [json.loads(l) for l in open(src)] if src else download_items()
    names = json.loads(NAMES.read_text()) if NAMES.exists() else {}
    exclude = json.loads(EXCLUDE.read_text()) if EXCLUDE.exists() else {}
    excluded = []
    sets = tile_sets(rows)
    places = collections.Counter(k for k, _ in sets)  # an ID can be in several separate places
    out = []
    for k, members in sets:
        first = members[0]['p']
        cat = CAT.search(first.get('title') or '')
        cat = cat.group(1) if cat else None
        days = sorted({date(r['p']) for r in members})
        ids = [r['id'] for r in members]
        cid = cat or f"tiles-{ids[0]}"
        if cat and places[k] > 1:
            cid = f'{cat}-{ids[0][-6:]}'
        why = exclude.get(cid) or black_and_white(members)
        if why:
            excluded.append({'id': cid, 'reason': why, 'members': ids})
            (THUMBS / f'{cid}.webp').unlink(missing_ok=True)
            print(f'{len(members):4} tiles  excluded: {why}  ({cid})', file=sys.stderr)
            continue
        g, picture = outline(members, THUMBS / f'{cid}.webp')
        if g is None:
            print('no pixels:', cid, file=sys.stderr)
            continue
        w, s, e, n = (math.degrees(g.bounds[0]), lat_of(g.bounds[1]), math.degrees(g.bounds[2]), lat_of(g.bounds[3]))
        biggest = max(g.geoms, key=lambda p: p.area).representative_point()
        if cid not in names:
            event = event_of(days[0], [w, s, e, n], [r['p'].get('title') or '' for r in members])
            place = place_of(math.degrees(biggest.x), lat_of(biggest.y))
            names[cid] = ' · '.join(x for x in (event, place) if x) or (cat or first.get('title'))
            NAMES.write_text(json.dumps(names, indent=1, ensure_ascii=False, sort_keys=True) + '\n')
        sensor = SENSORS.get(cat[:4]) if cat else None
        out.append({
            'id': cid,
            'name': names[cid],
            'catalogId': cat,
            'sensor': sensor,
            'date': days[0],
            'gsd': round(sorted(r['p']['gsd'] for r in members if r['p'].get('gsd'))[len(members) // 2], 3) if any(r['p'].get('gsd') for r in members) else None,
            'bbox': [round(w, 5), round(s, 5), round(e, 5), round(n, 5)],
            'area': round(area_m2(g)),
            'picture': picture,  # public/tiled/<id>.webp's lon/lat box, or None
            'members': ids,
            'outline': to_lonlat(g),
        })
        print(f"{len(members):4} tiles  {names[cid]}  ({cid})", file=sys.stderr)
    out.sort(key=lambda c: (c['date'], c['id']))
    OUT.write_text(json.dumps({'captures': out, 'excluded': excluded}, separators=(',', ':')) + '\n')
    print(f'{len(out)} captures, {sum(len(c["members"]) for c in out)} tiles -> {OUT} ({OUT.stat().st_size // 1024} KB)', file=sys.stderr)


if __name__ == '__main__':
    main()
