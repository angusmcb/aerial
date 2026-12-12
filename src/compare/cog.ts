// Direct COG rendering for MapLibre: a `cog://` protocol that reads only the
// byte ranges a Web Mercator tile needs, from whichever overview matches the
// tile's resolution, and warps them from the file's own CRS in the browser.
import { addProtocol } from 'maplibre-gl';
import { fromUrl, Pool, type GeoTIFF, type GeoTIFFImage } from 'geotiff';
import proj4 from 'proj4';

const TILE = 256;
const MERC_EXTENT = 20037508.342789244;

interface Level {
  image: GeoTIFFImage;
  width: number;
  height: number;
  res: number; // CRS units per pixel (square pixels assumed)
}

interface Cog {
  tiff: GeoTIFF;
  levels: Level[]; // finest first
  originX: number;
  originY: number;
  fromMerc: (xy: [number, number]) => [number, number];
}

export interface TileTiming {
  ms: number;
  level: number;
  windowPx: number;
}

const registry = new Map<string, string>(); // key -> COG url
const opened = new Map<string, Promise<Cog>>();
const listeners: Array<(t: TileTiming) => void> = [];

let pool: Pool | null = null;
try {
  pool = new Pool();
} catch (err) {
  console.warn('geotiff worker pool unavailable; decoding on main thread', err);
}

export function onCogTile(fn: (t: TileTiming) => void): void {
  listeners.push(fn);
}

/** Register a COG under a key; use `cog://<key>/{z}/{x}/{y}` as tile URL. */
export function registerCog(key: string, url: string): string {
  registry.set(key, url);
  return `cog://${key}/{z}/{x}/{y}`;
}

async function crsDef(image: GeoTIFFImage): Promise<string> {
  const keys = image.getGeoKeys() ?? {};
  const code: number | undefined = keys.ProjectedCSTypeGeoKey ?? keys.GeographicTypeGeoKey;
  if (!code) throw new Error('COG has no EPSG code in its GeoKeys');
  if (code === 3857 || code === 4326) return `EPSG:${code}`;
  if (code >= 32601 && code <= 32660) return `+proj=utm +zone=${code - 32600} +datum=WGS84 +units=m +no_defs`;
  if (code >= 32701 && code <= 32760) return `+proj=utm +zone=${code - 32700} +south +datum=WGS84 +units=m +no_defs`;
  const res = await fetch(`https://epsg.io/${code}.proj4`);
  if (!res.ok) throw new Error(`Unknown CRS EPSG:${code}`);
  return res.text();
}

async function openCog(url: string): Promise<Cog> {
  // 64 KiB blocks roughly match one 512 px JPEG tile; cache ~64 MiB.
  // (fromUrl forwards BlockedSourceOptions to the fetch source; its type omits them.)
  const opts = { blockSize: 65536, cacheSize: 1024 } as Parameters<typeof fromUrl>[1];
  const tiff = await fromUrl(url, opts);
  const count = await tiff.getImageCount();
  const first = await tiff.getImage(0);
  const [originX, originY] = first.getOrigin();
  const [res0] = first.getResolution();
  const levels: Level[] = [];
  for (let i = 0; i < count; i++) {
    const image = i === 0 ? first : await tiff.getImage(i);
    const subfile = Number(image.fileDirectory.getValue('NewSubfileType') ?? 0);
    if (subfile & 4) continue; // internal mask IFD
    levels.push({ image, width: image.getWidth(), height: image.getHeight(), res: (res0 * first.getWidth()) / image.getWidth() });
  }
  const def = await crsDef(first);
  const fwd = proj4('EPSG:3857', def);
  return { tiff, levels, originX, originY, fromMerc: (xy) => fwd.forward(xy) as [number, number] };
}

function getCog(key: string): Promise<Cog> {
  let p = opened.get(key);
  if (!p) {
    const url = registry.get(key);
    if (!url) return Promise.reject(new Error(`unregistered COG key ${key}`));
    p = openCog(url);
    opened.set(key, p);
  }
  return p;
}

/** Warm the header so the first tile isn't charged for it (returns header ms). */
export async function prefetchHeader(key: string): Promise<number> {
  const t0 = performance.now();
  await getCog(key);
  return performance.now() - t0;
}

async function renderTile(key: string, z: number, x: number, y: number, signal: AbortSignal): Promise<ImageBitmap> {
  const t0 = performance.now();
  const cog = await getCog(key);
  const size = (2 * MERC_EXTENT) / 2 ** z;
  const mx0 = -MERC_EXTENT + x * size;
  const my0 = MERC_EXTENT - y * size;
  // Tile corners in the COG's CRS: TL, TR, BL, BR.
  const c = [
    cog.fromMerc([mx0, my0]),
    cog.fromMerc([mx0 + size, my0]),
    cog.fromMerc([mx0, my0 - size]),
    cog.fromMerc([mx0 + size, my0 - size]),
  ];
  const xs = c.map((p) => p[0]);
  const ys = c.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const targetRes = (maxX - minX) / TILE;

  // Coarsest overview that still has at least the tile's resolution.
  let li = 0;
  for (let i = cog.levels.length - 1; i >= 0; i--) {
    if (cog.levels[i].res <= targetRes) { li = i; break; }
  }
  const lv = cog.levels[li];
  const px0 = Math.max(0, Math.floor((minX - cog.originX) / lv.res) - 1);
  const py0 = Math.max(0, Math.floor((cog.originY - maxY) / lv.res) - 1);
  const px1 = Math.min(lv.width, Math.ceil((maxX - cog.originX) / lv.res) + 1);
  const py1 = Math.min(lv.height, Math.ceil((cog.originY - minY) / lv.res) + 1);

  const out = new Uint8ClampedArray(TILE * TILE * 4);
  if (px1 > px0 && py1 > py0) {
    const ww = px1 - px0, wh = py1 - py0;
    const rgb = (await lv.image.readRGB({
      window: [px0, py0, px1, py1],
      interleave: true,
      pool,
      signal,
    } as Parameters<GeoTIFFImage['readRGB']>[0] & { interleave: true })) as unknown as Uint8Array;
    const spp = rgb.length / (ww * wh); // 3, or 4 if the file carries alpha
    for (let j = 0; j < TILE; j++) {
      const v = (j + 0.5) / TILE;
      for (let i = 0; i < TILE; i++) {
        const u = (i + 0.5) / TILE;
        // Bilinear interpolation of the corner coordinates: under a pixel of
        // error at 256 px for UTM<->Mercator, so no per-pixel proj4 calls.
        const w0 = (1 - u) * (1 - v), w1 = u * (1 - v), w2 = (1 - u) * v, w3 = u * v;
        const X = w0 * c[0][0] + w1 * c[1][0] + w2 * c[2][0] + w3 * c[3][0];
        const Y = w0 * c[0][1] + w1 * c[1][1] + w2 * c[2][1] + w3 * c[3][1];
        const col = Math.floor((X - cog.originX) / lv.res) - px0;
        const row = Math.floor((cog.originY - Y) / lv.res) - py0;
        if (col < 0 || row < 0 || col >= ww || row >= wh) continue;
        const s = (row * ww + col) * spp;
        const r = rgb[s], g = rgb[s + 1], b = rgb[s + 2];
        const a = spp === 4 ? rgb[s + 3] : r === 0 && g === 0 && b === 0 ? 0 : 255; // nodata=0, as TiTiler is asked
        const o = (j * TILE + i) * 4;
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
      }
    }
  }
  const bitmap = await createImageBitmap(new ImageData(out, TILE, TILE));
  const timing = { ms: performance.now() - t0, level: li, windowPx: Math.max(px1 - px0, py1 - py0) };
  listeners.forEach((fn) => fn(timing));
  return bitmap;
}

addProtocol('cog', async (params, abortController) => {
  const m = /^cog:\/\/([^/]+)\/(\d+)\/(\d+)\/(\d+)$/.exec(params.url);
  if (!m) throw new Error(`bad cog url ${params.url}`);
  const data = await renderTile(m[1], +m[2], +m[3], +m[4], abortController.signal);
  return { data };
});
