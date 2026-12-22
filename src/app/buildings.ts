// Buildings detected in the imagery: a STAC catalogue at
// buildings.angusmcb.com with one item per source image, using the source's
// own IDs, and a PMTiles archive per version. The edge Worker answers
// /buildings/{collection}/{id}.json with the TileJSON of the image's latest
// version and its "buildings:count" (tiles-worker src/latest.ts): one small
// request, cached for a day and then served stale while rechecked, answers
// both the card's chip and the map layer, which loads the same URL from the
// browser cache. (This replaced reading the catalogue's 3.6 MB
// collection.json to find which images have items, then each item.)
// 404: the image hasn't been processed. No "tiles": processed, no buildings.
// The notable feed carries the counts of its images, groups included
// (feedBuildings), so its cards ask nothing; the TileJSON itself is fetched
// by the map only when an image with buildings is shown.
import { EDGE_TILES, feedBuildings, type Footprint } from './oam';

export interface Buildings {
  /** TileJSON for the archive's tiles at the edge. */
  tilejson: string;
  count: number | null;
}

const cache = new Map<string, Promise<Buildings | null>>();

/** The buildings for an image, or null if there are none (yet). */
export function buildingsFor(f: Footprint): Promise<Buildings | null> {
  const key = `${f.collection}/${f.id}`;
  let p = cache.get(key);
  if (!p) {
    const tilejson = `${EDGE_TILES}/buildings/${encodeURIComponent(f.collection)}/${encodeURIComponent(f.id)}.json`;
    const known = feedBuildings.get(key);
    if (known !== undefined) return Promise.resolve(known ? { tilejson, count: known } : null);
    p = fetch(tilejson)
      .then((r) => {
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`Buildings: HTTP ${r.status}`);
        return r.json();
      })
      .then((tj) => {
        if (!Array.isArray(tj?.tiles)) return null;
        const count = tj['buildings:count'];
        return { tilejson, count: typeof count === 'number' ? count : null };
      })
      .catch(() => {
        cache.delete(key); // a network failure: try again next time
        return null;
      });
    cache.set(key, p);
  }
  return p;
}
