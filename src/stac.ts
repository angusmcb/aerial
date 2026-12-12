export const STAC_URL = 'https://api.imagery.hotosm.org/stac';
export const TITILER_URL = 'https://tiles.imagery.hotosm.org/raster';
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
    bbox: f.bbox,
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
