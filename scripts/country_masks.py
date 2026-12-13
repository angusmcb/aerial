"""Generate the viewer's country masks. Run from the repository root after npm ci."""
import json
import math
from collections import defaultdict
from pathlib import Path

import shapely as geo
from shapely.affinity import scale, translate

RADIUS = 5  # km
TOLERANCE = 6  # km
HULL_SCALE = 150  # km, relative to each connected component
KM = 111.195


def atlas(resolution):
    return json.loads(Path(f'node_modules/world-atlas/countries-{resolution}m.json').read_text())


def polygons(source, detailed):
    sx, sy = source['transform']['scale']
    tx, ty = source['transform']['translate']
    arcs = []
    for arc in source['arcs']:
        x = y = 0
        points = []
        for dx, dy in arc:
            x += dx
            y += dy
            points.append((x * sx + tx, y * sy + ty))
        arcs.append(points)

    def ring(ids):
        return [p for i in ids for p in (arcs[i] if i >= 0 else arcs[~i][::-1])[:-1]]

    for country in source['objects']['countries']['geometries']:
        name = country['properties']['name']
        # The 50m atlas includes just two Maldivian islands.
        if (name == 'Maldives') != detailed:
            continue
        parts = [country['arcs']] if country['type'] == 'Polygon' else country['arcs']
        for outer, *holes in parts:
            shell = ring(outer)
            if len(shell) < 3 or len({y for x, y in shell}) < 2:
                continue
            polygon = geo.Polygon(shell, [r for r in map(ring, holes) if len(r) >= 3])
            if not polygon.is_valid:
                polygon = polygon.buffer(0)
            if not polygon.is_empty:
                yield name, polygon


def expand(polygon):
    # Work in local kilometres. Split large land masses into latitude bands
    # so longitude scaling follows the coast even at high latitudes.
    _, south, _, north = polygon.bounds
    pieces = []
    for bottom in range(math.floor(south / 5) * 5, math.ceil(north / 5) * 5, 5):
        strip = polygon.intersection(geo.box(-180, bottom, 180, bottom + 5))
        if strip.is_empty:
            continue
        mid = (max(bottom, south) + min(bottom + 5, north)) / 2
        kx = KM * math.cos(math.radians(mid))
        local = scale(strip, kx, KM, origin=(0, 0))
        pieces.append(scale(local.buffer(RADIUS, quad_segs=3), 1 / kx, 1 / KM, origin=(0, 0)))
    return geo.union_all(pieces)


def coastal_hull(outline, land, tolerance):
    """Choose chords between buffer vertices, never cutting across land."""
    geo.prepare(land)

    def ring_hull(original, reduced):
        points = list(original.coords)
        result = [points[0]]

        def chord(i, j):
            if j > i + 1 and land.intersects(geo.LineString([points[i], points[j]])):
                # Retain the most prominent headland on the skipped section.
                a, b = points[i]
                dx, dy = points[j][0] - a, points[j][1] - b
                mid = max(range(i + 1, j), key=lambda k:
                          abs(dx * (points[k][1] - b) - dy * (points[k][0] - a)))
                chord(i, mid)
                chord(mid, j)
            else:
                result.append(points[j])

        i = 0
        for xy in list(reduced.coords)[1:]:
            j = points.index(xy, i + 1)
            chord(i, j)
            i = j
        return result

    while tolerance >= 0.5 / KM:
        reduced = outline.simplify(tolerance)
        if reduced.covers(land):
            return reduced
        parts = []
        for p, q in zip(geo.get_parts(outline), geo.get_parts(reduced), strict=True):
            shell = ring_hull(p.exterior, q.exterior)
            holes = [ring_hull(a, b) for a, b in zip(p.interiors, q.interiors, strict=True)]
            parts.append(geo.Polygon(shell, holes))
        hull = geo.MultiPolygon(parts)
        if hull.is_valid and hull.covers(land):
            return hull
        # A chord can skip an entire island or cross another simplified ring.
        tolerance /= 2
    return outline


def masks(source):
    groups = defaultdict(list)
    for name, part in polygons(source, False):
        groups[name].append(part)
    for name, part in polygons(atlas(10), True):
        groups[name].append(part)
    # Never subtract a neighbour’s offshore margin from actual land.
    land = [geo.union_all(parts) for parts in groups.values()]
    buffered = []
    for (name, parts), original in zip(groups.items(), land):
        outline = geo.union_all([expand(p) for p in parts])
        # Close bays per connected component. A hull around a whole country
        # would bridge oceans between distant islands. GEOS uses a relative
        # edge length ratio, so reduce it for continental-scale components.
        hulls = []
        for p in geo.get_parts(outline):
            west, south, east, north = p.bounds
            width = (east - west) * math.cos(math.radians((south + north) / 2))
            span = KM * math.hypot(width, north - south)
            ratio = min(1.0, HULL_SCALE / max(span, 1))
            hulls.append(p.convex_hull if ratio == 1 else geo.concave_hull(p, ratio=ratio).union(p))
        outline = geo.union_all(hulls)
        area = coastal_hull(outline, original, TOLERANCE / KM)
        if not area.covers(original):
            raise ValueError(f'Coastline cut through land in {name}')
        # Compare buffers on both sides of the date line.
        if area.bounds[0] < -180 or area.bounds[2] > 180:
            world = geo.box(-180, -90, 180, 90)
            area = geo.union_all([translate(area, xoff=dx).intersection(world)
                                  for dx in (-360, 0, 360)])
        buffered.append(area)
    tree = geo.STRtree(buffered)
    for i, name in enumerate(groups):
        area = buffered[i]
        for j in sorted(tree.query(area, predicate='intersects')):
            if i != j:
                area = area.difference(buffered[j].difference(land[i]))
        yield name, area


def generate():
    source = atlas(50)
    transform = source['transform']
    sx, sy = transform['scale']
    tx, ty = transform['translate']
    # Split rings at junctions so neighbouring countries reuse one border.
    neighbours = defaultdict(set)
    rings = []
    countries = []

    def quantize(line):
        coords = []
        for lon, lat in line.coords:
            xy = round((lon - tx) / sx), round((lat - ty) / sy)
            if not coords or coords[-1] != xy:
                coords.append(xy)
        return coords

    for name, area in masks(source):
        parts = []
        for p in geo.get_parts(area):
            if p.geom_type != 'Polygon':
                continue
            outer = quantize(p.exterior)
            if len(outer) < 4:
                continue
            ids = []
            for ring in [outer, *map(quantize, p.interiors)]:
                if len(ring) < 4:
                    continue
                for a, b in zip(ring, ring[1:]):
                    neighbours[a].add(b)
                    neighbours[b].add(a)
                rings.append((ring, ids))
            parts.append(ids)
        countries.append([name, parts])

    arcs = []
    seen = {}
    for ring, ids in rings:
        start = 0
        for end in range(1, len(ring)):
            if end < len(ring) - 1 and len(neighbours[ring[end]]) == 2:
                continue
            # The worker counts ray crossings irrespective of direction.
            segment = tuple(ring[start:end + 1])
            start = end
            key = min(segment, segment[::-1])
            if key not in seen:
                seen[key] = len(arcs)
                arcs.append([segment[0]] + [(x-u, y-v) for (u, v), (x, y)
                                            in zip(segment, segment[1:])])
            ids.append(seen[key])
    result = dict(transform, countries=countries, arcs=arcs)
    Path('country-masks.json').write_text(json.dumps(result, separators=(',', ':')) + '\n')
    print(len(countries), 'countries,', sum(map(len, arcs)), 'points')


if __name__ == '__main__':
    generate()
