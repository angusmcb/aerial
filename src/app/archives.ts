// PMTiles archives drawn by the map straight from their files, not through
// the edge Worker's z/x/y tiles (a Worker request per tile): each image's
// detected buildings, and OAM's footprints (copied into R2 by the Worker's
// cron, tiles-worker src/mirror.ts). Both sit at buildings.angusmcb.com, an
// R2 bucket's public domain: range requests over HTTP/2, CORS.
//
// MapLibre asks for `archive://<archive URL>` (a TileJSON made from the
// archive's header and metadata) and `archive://<archive URL>/{z}/{x}/{y}`.
// Each archive's first read starts as soon as it is likely to be needed
// (a buildings archive when its image is hovered or picked, see prepare; the
// footprints from the page's inline script, see useEarlyReads): its first 16 KiB, which hold the
// header, the root directory, the metadata and, in a small archive, its
// first tiles, then (when the header says there are any, up to LEAVES) the
// leaf directories in one more read. PMTiles is handed those reads in place
// of its own requests for the same bytes (PrefetchedSource), so a tile needs
// only its own request.
import { addProtocol } from 'maplibre-gl';
import { bytesToHeader, PMTiles, type Header } from 'pmtiles';
import { PrefetchedSource, type EarlyRead, type PendingRead } from './earlyreads';

const SCHEME = 'archive://';
/** The first read: PMTiles' own size for it. */
const FIRST = 16384;
/** Leaf directories up to this size are read whole, right after the header
 * (none of the archives seen in December 2026 had any: up to 3.3 MB of tiles
 * fit their root directory). Larger ones are read leaf by leaf, as needed. */
const LEAVES = 65536;

// As PMTiles' own FetchSource: Chromium on Windows doesn't cache range
// responses reliably.
const ua = globalThis.navigator?.userAgent ?? '';
const NO_STORE = /Windows/.test(ua) && /Chrome|Chromium|Edg|OPR|Brave/.test(ua);

async function readRange(url: string, offset: number, length: number): Promise<EarlyRead | undefined> {
  try {
    const range = `${offset}-${offset + length - 1}`;
    // A URL of the range's own (R2 ignores the query), as PrefetchedSource
    // does: Chromium reads one URL's cache entry one request at a time.
    const r = await fetch(`${url}?bytes=${range}`, { headers: { Range: `bytes=${range}` }, cache: NO_STORE ? 'no-store' : 'default' });
    if (r.status !== 206) {
      void r.body?.cancel();
      return undefined;
    }
    const h = (k: string) => r.headers.get(k) ?? undefined;
    return { offset, data: await r.arrayBuffer(), etag: h('ETag'), cacheControl: h('Cache-Control'), expires: h('Expires') };
  } catch {
    return undefined;
  }
}

interface Archive {
  pmtiles: PMTiles;
  header: Promise<Header | undefined>;
}
const archives = new Map<string, Archive>();

/** Reads of an archive already started elsewhere (the page's inline script
 * reads the footprint archive's first bytes before the app has loaded):
 * used in place of the archive's own first reads. Before its first use. */
export function useEarlyReads(url: string, reads: PendingRead[]): void {
  if (archives.has(url) || !reads.length) return;
  const first = reads.find((r) => r.offset === 0);
  const header = (first?.read ?? Promise.resolve(undefined)).then((r) => (r && r.data.byteLength >= 127 ? bytesToHeader(r.data, r.etag) : undefined), () => undefined);
  archives.set(url, { pmtiles: new PMTiles(new PrefetchedSource(url, reads)), header });
}

/** The archive's reader, its first reads started (once per archive). */
function archive(url: string): Archive {
  let a = archives.get(url);
  if (!a) {
    const reads: PendingRead[] = [];
    const start = (offset: number, length: number) => {
      const read = readRange(url, offset, length);
      reads.push({ offset, length, read });
      return read;
    };
    const header = start(0, FIRST).then((first) => {
      if (!first || first.data.byteLength < 127) return undefined;
      const h = bytesToHeader(first.data, first.etag);
      // Registered before PMTiles reads this header, so its first leaf
      // request finds the read already listed.
      const leaves = h.leafDirectoryLength ?? 0;
      if (leaves > 0 && leaves <= LEAVES && h.leafDirectoryOffset + leaves > FIRST) start(h.leafDirectoryOffset, leaves);
      return h;
    });
    a = { pmtiles: new PMTiles(new PrefetchedSource(url, reads)), header };
    archives.set(url, a);
  }
  return a;
}

/** Start reading an archive's header and directories, ahead of the map. */
export function prepare(url: string): void {
  archive(url);
}

/** The source URL MapLibre is given for an archive (its TileJSON). */
export const sourceUrl = (url: string) => SCHEME + url;
/** The archive's tile URL template, for a source given its zooms directly. */
export const tileUrl = (url: string) => `${SCHEME}${url}/{z}/{x}/{y}`;

/** Tiles fetched ahead of MapLibre (warm), each handed over once. */
const warmed = new Map<string, Promise<ArrayBuffer | undefined>>();
const tileKey = (url: string, z: number, x: number, y: number) => `${url}/${z}/${x}/${y}`;
/** Archives whose low zooms come from another archive (splice). */
const splices = new Map<string, { from: string; maxZoom: number }>();
/** Serve `url`'s tiles up to `maxZoom` from the archive at `from` (same
 * layers and properties): the footprints' rebuilt low zooms. Before the map
 * asks for any of them. */
export function splice(url: string, from: string, maxZoom: number): void {
  splices.set(url, { from, maxZoom });
  archive(from);
}
async function tile(url: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer | undefined> {
  const s = splices.get(url);
  if (s && z <= s.maxZoom) url = s.from;
  const r = await archive(url).pmtiles.getZxy(z, x, y, signal);
  return r?.data;
}

/** Fetch these tiles now, for MapLibre to take when it asks. */
export function warm(url: string, tiles: Array<[number, number, number]>): void {
  for (const [z, x, y] of tiles) {
    const k = tileKey(url, z, x, y);
    if (warmed.has(k)) continue;
    const p = tile(url, z, x, y).catch(() => undefined);
    warmed.set(k, p);
    while (warmed.size > 32) warmed.delete(warmed.keys().next().value!);
  }
}

/** The archive's zooms and bounds, once its header is in. */
export async function extent(url: string): Promise<{ minzoom: number; maxzoom: number; bounds: [number, number, number, number] } | undefined> {
  const h = await archive(url).header;
  return h && { minzoom: h.minZoom, maxzoom: h.maxZoom, bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat] };
}

addProtocol('archive', async ({ url }, abort) => {
  const path = url.slice(SCHEME.length);
  const m = /^(.+\.pmtiles)\/(\d+)\/(\d+)\/(\d+)$/.exec(path);
  if (m) {
    const [, archiveUrl, z, x, y] = m;
    const k = tileKey(archiveUrl!, +z!, +x!, +y!);
    const early = warmed.get(k);
    warmed.delete(k);
    const data = (early && (await early)) ?? (await tile(archiveUrl!, +z!, +x!, +y!, abort.signal));
    return { data: data ?? new ArrayBuffer(0) };
  }
  // The TileJSON: zooms and bounds from the header, layers from the metadata.
  const a = archive(path);
  const h = await a.pmtiles.getHeader();
  const meta = (await a.pmtiles.getMetadata().catch(() => ({}))) as { vector_layers?: unknown[]; attribution?: string };
  return {
    data: {
      tilejson: '3.0.0',
      tiles: [tileUrl(path)],
      minzoom: h.minZoom,
      maxzoom: h.maxZoom,
      bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat],
      vector_layers: meta.vector_layers ?? [],
      ...(meta.attribution && { attribution: meta.attribution }),
    },
  };
});
