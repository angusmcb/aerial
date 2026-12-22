// A selected OAM capture of several tiles drawn as one TiTiler mosaic
// (titiler-pgstac's /searches), instead of a tile source per tile. Trial:
// DigitalGlobe's 2017 hurricane captures come as 9-85 tiles, sometimes
// across several uploads.
//
// A capture listed in public/tiled/captures.json (tiled.ts) is exactly its tiles.
// Otherwise, with a catalog ID in the title (captures.ts catalogId) the mosaic is every
// OAM item with that ID at the capture's resolution (STAC search), so the
// whole capture shows however little of it has been in view. Otherwise it
// is the tiles seen so far, so its URL changes as more are panned into.
//
// Registering a search is idempotent: TiTiler names it by a hash of the
// query, so the same capture always gets the same tile URLs (and cache).
import { STAC_URL, TITILER_URL, stacBbox } from '../stac';
import { catalogId, isSurvey } from './captures';
import { tiledOf } from './tiled';
import { PREVIEW_MIN_ZOOM, tileUrl, type Footprint } from './oam';

export type Bbox = [number, number, number, number];
export interface Mosaic { tiles: string; bounds: Bbox; ids: string[]; minzoom: number }

/** Zoomed out further, a mosaic tile reads too many files (9 s at z9). */
const MOSAIC_MIN_ZOOM = 11;
/** A listed capture's mosaic is its only tiles (2-8 s a tile at z10), over
 * its picture: its tiles one by one would show their joins and, where two
 * uploads overlap, each strip's dark rim. */
const LISTED_MIN_ZOOM = PREVIEW_MIN_ZOOM;

const cache = new Map<string, Promise<Mosaic | null>>();

/** One tile source for these scenes of one capture; null if not worth one
 * (a single file, not OAM) or if TiTiler or STAC fail. */
export function captureMosaic(scenes: Footprint[], extent: (f: Footprint) => Bbox | undefined, nodata: boolean): Promise<Mosaic | null> {
  const first = scenes[0];
  const listed = first && tiledOf(first);
  if ((scenes.length < 2 && !listed) || !first || scenes.some((f) => f.collection !== 'openaerialmap' || f.renderParams)) return Promise.resolve(null);
  // A drone survey's flights are separate orthomosaics, overlapping a lot
  // and a metre or so apart: each is drawn on its own, its rim cleaned
  // (edges.ts). One mosaic either drew every white roof twice (the
  // brightest pixel of each flight, as below) or, taking the first
  // flight's pixel, its dark rim through the next one (Kakuma).
  if (!listed && isSurvey(scenes)) return Promise.resolve(null);
  const cat = catalogId(first);
  // The render settings the first tile's own tiles would use (nodata, bands).
  const query = tileUrl(first, nodata).split('?')[1] ?? '';
  const key = `${listed ? `listed:${listed.id}` : (cat ?? scenes.map((f) => f.id).sort().join(','))}|${query}`;
  let p = cache.get(key);
  if (!p) {
    p = build(scenes, extent, cat, query).catch((e) => {
      console.warn('Mosaic failed', e);
      return null;
    });
    cache.set(key, p);
  }
  return p;
}

async function build(scenes: Footprint[], extent: (f: Footprint) => Bbox | undefined, cat: string | null, query: string): Promise<Mosaic | null> {
  let members = scenes.map((f) => ({ id: f.id, bbox: extent(f) }));
  const listed = tiledOf(scenes[0]!);
  if (listed) members = listed.members.map((id) => ({ id, bbox: listed.bbox }));
  else if (cat) {
    const found = await searchCatalogId(cat, scenes[0]!.gsd);
    if (found.length > 1) members = found;
  }
  const boxes = members.map((m) => m.bbox).filter((b): b is Bbox => !!b);
  if (members.length < 2 || !boxes.length) return null;
  const bounds: Bbox = [
    Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3])),
  ];
  const ids = members.map((m) => m.id).sort();
  const res = await fetch(`${TITILER_URL}/searches/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      collections: ['openaerialmap'],
      ids,
      'filter-lang': 'cql2-json',
      metadata: { name: cat ? `Capture ${cat}` : `Capture of ${ids.length} tiles`, bounds },
    }),
  });
  if (!res.ok) throw new Error(`register: HTTP ${res.status}`);
  const { id } = await res.json();
  // Every item under the tile, even one whose footprint an earlier one
  // already covers: DigitalGlobe's tiles share a grid, and two uploads of a
  // capture can each fill part of one cell under the same footprint
  // (105001000BB89B00 off Virgin Gorda). By default pgstac skips the second.
  // And the brightest value per pixel, not the first file's: DigitalGlobe's
  // edges are JPEG-smeared near-black, not 0, so the first file's rim drew
  // a dark, speckled line through the other's pixels where they meet, one
  // the edge cleaner can't reach (it is inside the image). Same capture, so
  // where both have real pixels they barely differ. Costs about 1 s a tile.
  const all = 'skipcovered=false&exitwhenfull=false&pixel_selection=highest';
  const minzoom = listed ? LISTED_MIN_ZOOM : MOSAIC_MIN_ZOOM;
  return { tiles: `${TITILER_URL}/searches/${id}/tiles/WebMercatorQuad/{z}/{x}/{y}?${query}&${all}`, bounds, ids, minzoom };
}

/** Every OAM item whose title has this catalog ID, at this resolution (2%):
 * one image uploaded at two resolutions would otherwise draw twice. */
async function searchCatalogId(cat: string, gsd: number | null): Promise<Array<{ id: string; bbox: Bbox }>> {
  const res = await fetch(`${STAC_URL}/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      collections: ['openaerialmap'],
      'filter-lang': 'cql2-json',
      filter: { op: 'like', args: [{ property: 'title' }, `%${cat}%`] },
      limit: 500,
      fields: { include: ['id', 'bbox', 'properties.gsd'], exclude: ['assets', 'links', 'geometry'] },
    }),
  });
  if (!res.ok) throw new Error(`STAC search: HTTP ${res.status}`);
  const { features } = await res.json();
  return (features as Array<{ id: string; bbox: number[]; properties: { gsd?: number } }>)
    .filter((f) => !gsd || !f.properties.gsd || Math.abs(f.properties.gsd / gsd - 1) < 0.02)
    .map((f) => ({ id: f.id, bbox: stacBbox(f.bbox) }));
}
