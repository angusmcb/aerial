// Buildings detected in the imagery: a STAC catalogue with one item per
// source image, at collections/{collection}/items/{item_id}.json using the
// source's own IDs, each with a PMTiles asset (layer "buildings", z12-16).
// Items with zero detections have no PMTiles asset. The map reads the
// archive's tiles from the edge Worker (EDGE_TILES), which serves the same
// bucket as z/x/y tiles, rather than the PMTiles file itself.
import { EDGE_TILES, type Footprint } from './oam';

const BASE = 'https://buildings.angusmcb.com';

export interface Buildings {
  /** TileJSON for the archive's tiles at the edge. */
  tilejson: string;
  count: number | null;
}

/**
 * The edge TileJSON for a buildings archive URL, or null if the URL isn't of
 * the form the edge serves (collections/{c}/items/{id}/{version}/buildings.pmtiles).
 */
export function edgeTileJson(href: string): string | null {
  const m = /^https:\/\/buildings\.angusmcb\.com\/stac\/collections\/([\w.-]+)\/items\/([\w.-]+)\/([\w.-]+)\/buildings\.pmtiles$/.exec(href);
  return m ? `${EDGE_TILES}/buildings/${m[1]}/${m[2]}/${m[3]}.json` : null;
}

const cache = new Map<string, Promise<Buildings | null>>();
const collectionItems = new Map<string, Promise<Set<string> | null>>();

function itemUrl(f: Footprint): string {
  return `${BASE}/stac/collections/${f.collection}/items/${encodeURIComponent(f.id)}.json`;
}

/** Skip item requests for cards that aren't in the buildings catalogue. */
export async function listedBuildingsFor(f: Footprint): Promise<Buildings | null> {
  const { collection } = f;
  let items = collectionItems.get(collection);
  if (!items) {
    const url = `${BASE}/stac/collections/${collection}/collection.json`;
    items = fetch(url).then(async (r) => {
      if (r.status === 404) return new Set<string>();
      if (!r.ok) throw new Error(`Buildings collection: HTTP ${r.status}`);
      const { links } = await r.json() as { links: Array<{ rel: string; href: string }> };
      return new Set(links.filter((link) => link.rel === 'item').map((link) => new URL(link.href, url).href));
    }).catch(() => {
      collectionItems.delete(collection);
      return null;
    });
    collectionItems.set(collection, items);
  }
  const links = await items;
  return !links || links.has(itemUrl(f)) ? buildingsFor(f) : null;
}

/** The buildings for an image, or null if there are none (yet). */
export function buildingsFor(f: Footprint): Promise<Buildings | null> {
  const key = `${f.collection}/${f.id}`;
  let p = cache.get(key);
  if (!p) {
    p = fetch(itemUrl(f))
      .then((r) => {
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`Buildings item: HTTP ${r.status}`);
        return r.json();
      })
      .then((item) => {
        const href = item?.assets?.pmtiles?.href;
        const tilejson = typeof href === 'string' ? edgeTileJson(href) : null;
        if (!tilejson) return null;
        const count = item.properties?.['buildings:count'];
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
