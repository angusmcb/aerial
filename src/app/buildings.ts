// Buildings detected in the imagery: a STAC catalogue at
// buildings.angusmcb.com with one item per source image (using the source's
// own IDs) and a PMTiles archive per version, read straight from there (an
// R2 bucket's public domain, so no Worker request is made). The item names
// its latest version's archive (assets.pmtiles) and its "buildings:count":
// 404: the image hasn't been processed; a count of 0 and no archive:
// processed, no buildings. The map draws the archive through archives.ts.
//
// The notable feed carries the counts of its images, groups included
// (feedBuildings), so its cards ask nothing; the item is read when an image
// is hovered or shown, for its archive, and for cards off the feed.
import { prepare } from './archives';
import { feedBuildings, type Footprint } from './oam';

export const BUILDINGS_STAC = 'https://buildings.angusmcb.com/stac';
export const buildingsItemUrl = (f: Pick<Footprint, 'collection' | 'id'>) =>
  `${BUILDINGS_STAC}/collections/${encodeURIComponent(f.collection)}/items/${encodeURIComponent(f.id)}.json`;

export interface Buildings {
  /** The archive's URL, when it has buildings (null if not known here). */
  archive: string | null;
  count: number | null;
}

const items = new Map<string, Promise<any>>();
/** The image's buildings item, null if not processed yet (404). Fetched once;
 * a failure is asked again next time (rejects). Shared with the details. */
export function buildingsItem(f: Pick<Footprint, 'collection' | 'id'>): Promise<any> {
  const url = buildingsItemUrl(f);
  let p = items.get(url);
  if (!p) {
    p = fetch(url).then((r) => {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Buildings: HTTP ${r.status}`);
      return r.json();
    });
    p.catch(() => items.delete(url));
    items.set(url, p);
  }
  return p;
}

/** The item's archive and count, or null when there are no buildings to draw. */
function fromItem(item: any): Buildings | null {
  const count = item?.properties?.['buildings:count'];
  const href = item?.assets?.pmtiles?.href;
  if (typeof href !== 'string' || !/^https:\/\//.test(href) || count === 0) return null;
  return { archive: href, count: typeof count === 'number' ? count : null };
}

/** The image's buildings for its card, null if there are none (yet), or
 * undefined if the catalogue couldn't be reached:
 * from the feed when it knows (archive: null), else from the item. */
export function buildingsFor(f: Footprint): Promise<Buildings | null | undefined> {
  const known = feedBuildings.get(`${f.collection}/${f.id}`);
  if (known !== undefined) return Promise.resolve(known ? { archive: null, count: known } : null);
  return buildingsItem(f).then(fromItem, () => undefined);
}

/** The image's buildings for the map: always with its archive (undefined as above). */
export function buildingsArchive(f: Footprint): Promise<Buildings | null | undefined> {
  if (feedBuildings.get(`${f.collection}/${f.id}`) === 0) return Promise.resolve(null);
  return buildingsItem(f).then(fromItem, () => undefined);
}

/** Hovered or about to be shown: start reading its archive's header. */
export function prepareBuildings(f: Footprint): void {
  const known = feedBuildings.get(`${f.collection}/${f.id}`);
  if (known === 0 || known === null) return;
  void buildingsArchive(f).then((b) => b?.archive && prepare(b.archive));
}
