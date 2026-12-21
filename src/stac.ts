export const STAC_URL = 'https://api.imagery.hotosm.org/stac';
export const TITILER_URL = 'https://tiles.imagery.hotosm.org/raster';
/**
 * TiTiler's previews, /info and /statistics through the edge worker, which
 * keeps them (tiles-worker src/titiler.ts): TiTiler's CDN keeps none, so
 * each preview took 0.7-2.4 s for every visitor. The worker also asks for
 * the newest list's first previews as it serves that list. Map tiles still
 * go to TiTiler directly. If the worker fails, titilerFetch asks TiTiler.
 */
export const PREVIEW_URL = 'https://edge.angusmcb.com/titiler';
export const COLLECTION = 'openaerialmap';

export interface OamItem {
  id: string;
  title: string;
  date: string;
  gsd: number;
  bbox: [number, number, number, number];
  cogUrl: string;
  fileSize?: number;
  crs?: string;
}

/**
 * A STAC bbox as [west, south, east, north]. Some OAM items have their
 * latitudes the wrong way round (Freetown, DroneTM 2025: south 8.500, north
 * 8.397), which drew the image upside down between them. West may be east
 * of east (an image across the antimeridian), so only latitudes are swapped.
 */
export function stacBbox(b: number[]): [number, number, number, number] {
  return [b[0]!, Math.min(b[1]!, b[3]!), b[2]!, Math.max(b[1]!, b[3]!)];
}

export async function fetchItem(id: string): Promise<OamItem> {
  const res = await fetch(`${STAC_URL}/collections/${COLLECTION}/items/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`STAC item ${id}: HTTP ${res.status}`);
  const f = await res.json();
  const visual = f.assets?.visual;
  if (!visual) throw new Error(`STAC item ${id} has no visual asset`);
  return {
    id: f.id,
    title: f.properties.title ?? f.id,
    date: (f.properties.datetime ?? f.properties.start_datetime ?? '').slice(0, 10),
    gsd: f.properties.gsd,
    bbox: stacBbox(f.bbox),
    // Some older assets are listed as http://; the bucket serves https too.
    cogUrl: String(visual.href).replace(/^http:\/\//, 'https://'),
    fileSize: visual['file:size'],
    crs: visual['proj:code'],
  };
}

export function titilerTiles(id: string, bust?: string): string {
  const cb = bust ? `&cb=${bust}` : '';
  return `${TITILER_URL}/collections/${COLLECTION}/items/${id}/tiles/WebMercatorQuad/{z}/{x}/{y}?assets=visual&nodata=0${cb}`;
}

/**
 * fetch(), but a TiTiler response already in the browser's cache is used
 * however old it is. TiTiler sends `max-age=3600` and no ETag or
 * Last-Modified, so after an hour the browser would otherwise download the
 * whole response again. Safe here: a TiTiler URL names the item and every
 * render setting, and an OAM file doesn't change under its ID. A cached
 * error (TiTiler's 500s carry the same max-age) is asked for again rather
 * than replayed; 4xx answers (404: a tile outside the image) are kept.
 * Other URLs are fetched as usual.
 */
export async function titilerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (url.startsWith(PREVIEW_URL)) {
    // From the worker; TiTiler itself if the worker can't answer.
    const direct = TITILER_URL + url.slice(PREVIEW_URL.length);
    try {
      const r = await fetch(url, { ...init, cache: 'force-cache' });
      if (r.ok || r.status < 500) return r;
      void r.body?.cancel();
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
    }
    return titilerFetch(direct, init);
  }
  if (!url.startsWith(TITILER_URL)) return fetch(url, init);
  const r = await fetch(url, { ...init, cache: 'force-cache' });
  // 4xx (a 404 tile outside the image, a 400 for a bad request) are answers.
  if (r.ok || r.status < 500) return r;
  void r.body?.cancel();
  return fetch(url, { ...init, cache: 'reload' });
}
