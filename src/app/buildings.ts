// Buildings detected in the imagery: a STAC catalogue with one item per
// source image, at collections/{collection}/items/{item_id}.json using the
// source's own IDs, each with a PMTiles asset (layer "buildings", z12-16).
// Few images have one yet; for the rest the item is a 404.
import type { Footprint } from './oam';

const BASE = 'https://buildings.angusmcb.com';

export interface Buildings {
  pmtiles: string;
  count: number | null;
}

const cache = new Map<string, Promise<Buildings | null>>();

/** The buildings for an image, or null if there are none (yet). */
export function buildingsFor(f: Footprint): Promise<Buildings | null> {
  const key = `${f.collection}/${f.id}`;
  let p = cache.get(key);
  if (!p) {
    p = fetch(`${BASE}/stac/collections/${f.collection}/items/${encodeURIComponent(f.id)}.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then((item) => {
        const href = item?.assets?.pmtiles?.href;
        if (!href) return null;
        const count = item.properties?.['buildings:count'];
        return { pmtiles: href, count: typeof count === 'number' ? count : null };
      })
      .catch(() => {
        cache.delete(key); // a network failure: try again next time
        return null;
      });
    cache.set(key, p);
  }
  return p;
}
