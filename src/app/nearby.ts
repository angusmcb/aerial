import type { Entry } from './catalogue';
import { matchesFilters, type Filters } from './oam';

// Catalogue bounds are approximate. Rank by great-circle distance to the
// image centre, including across the antimeridian.
export function nearby(entries: Entry[], center: { lng: number; lat: number }, filters: Filters, exclude: Set<string>) {
  const rad = Math.PI / 180;
  const cos = Math.cos(center.lat * rad);
  const hits = [];
  for (const { props, bbox: [w, s, e, n] } of entries) {
    if (exclude.has(String(props._id)) || !matchesFilters(props, filters)) continue;
    const lat = (s + n) / 2;
    const a = Math.sin((lat - center.lat) * rad / 2) ** 2 +
      cos * Math.cos(lat * rad) * Math.sin(((w + e) / 2 - center.lng) * rad / 2) ** 2;
    hits.push({ props, a });
  }
  return hits.sort((x, y) => x.a - y.a).slice(0, 3).map(({ props, a }) => ({
    props, km: 12742 * Math.asin(Math.sqrt(Math.min(1, a))),
  }));
}
