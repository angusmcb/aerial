// Builds the search index off the main thread (decoding ~1,200 tiles froze
// the page for about a second). See catalogue.ts.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { PMTiles, findTile, zxyToTileId } from 'pmtiles';
import { FOOTPRINTS_PMTILES, FOOTPRINT_LAYER, searchHaystack } from './oam';
import type { Entry } from './catalogue';
import { PrefetchedSource, asPending, type EarlyRead } from './earlyreads';

const INDEX_ZOOM = 7;

// Its own reader (a worker can't share the map's), starting from the bytes
// the page has already read: the header and first directories, which it
// would otherwise fetch again (from the HTTP cache at best; never on
// Chromium for Windows, which doesn't cache range responses).
let footprintArchive: PMTiles;

onmessage = (e: MessageEvent<{ reads: EarlyRead[] }>) => {
  onmessage = null;
  footprintArchive = new PMTiles(new PrefetchedSource(FOOTPRINTS_PMTILES, asPending(e.data.reads)));
  build().then(
    (entries) => postMessage({ entries }),
    (err) => postMessage({ error: String(err) }),
  );
};

async function build(): Promise<Entry[]> {
  const byId = new Map<string, Entry>();
  for (const { x, y, data } of await zoomTiles(INDEX_ZOOM)) {
    const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers[FOOTPRINT_LAYER];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const id = String(f.properties._id);
      const [x0, y0, x1, y1] = f.bbox();
      const b = tileBbox(x, y, layer.extent, x0, y0, x1, y1);
      const e = byId.get(id);
      if (e) {
        // Split across tiles: merge the pieces.
        e.bbox = [Math.min(e.bbox[0], b[0]), Math.min(e.bbox[1], b[1]), Math.max(e.bbox[2], b[2]), Math.max(e.bbox[3], b[3])];
      } else {
        byId.set(id, { props: f.properties, bbox: b, haystack: searchHaystack(f.properties) });
      }
    }
  }
  return [...byId.values()];
}

/**
 * Every tile of zoom `z`, in as few range requests as possible. S3 serves
 * the archive over HTTP/1.1 (six connections per host, shared with the
 * map's own footprint tiles): 34 separate requests for z3 took about 8 s on
 * a fresh page. The archive is clustered (tiles in tile-id order), so one
 * zoom's tiles mostly sit next to each other in the file.
 */
async function zoomTiles(z: number): Promise<Array<{ x: number; y: number; data: ArrayBuffer }>> {
  const a = footprintArchive;
  const header = await a.getHeader();
  const locate = async (tileId: number): Promise<{ offset: number; length: number } | null> => {
    let offset = header.rootDirectoryOffset;
    let length = header.rootDirectoryLength;
    for (let depth = 0; depth < 4; depth++) {
      const dir = await a.cache.getDirectory(a.source, offset, length, header);
      const e = findTile(dir, tileId);
      if (!e) return null;
      if (e.runLength > 0) return { offset: e.offset, length: e.length };
      offset = header.leafDirectoryOffset + e.offset; // a leaf directory
      length = e.length;
    }
    return null;
  };
  const n = 2 ** z;
  const wanted: Array<{ x: number; y: number; offset: number; length: number }> = [];
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) {
      const at = await locate(zxyToTileId(z, x, y));
      if (at && at.length) wanted.push({ x, y, ...at });
    }
  }
  if (!wanted.length) return [];
  // Read neighbouring tiles together: runs of tiles with small gaps between
  // them become one range request each.
  const byOffset = [...wanted].sort((p, q) => p.offset - q.offset);
  const runs: Array<typeof wanted> = [];
  for (const t of byOffset) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && t.offset - (last.offset + last.length) < 64 * 1024) run.push(t);
    else runs.push([t]);
  }
  const out = await Promise.all(
    runs.map(async (run) => {
      const start = run[0].offset;
      const end = Math.max(...run.map((t) => t.offset + t.length));
      const span = await a.source.getBytes(header.tileDataOffset + start, end - start);
      return Promise.all(
        run.map(async (t) => ({
          x: t.x,
          y: t.y,
          data: await a.decompress(span.data.slice(t.offset - start, t.offset - start + t.length), header.tileCompression),
        })),
      );
    }),
  );
  return out.flat();
}

/** Tile-local coordinates to lon/lat. */
function tileBbox(tx: number, ty: number, extent: number, x0: number, y0: number, x1: number, y1: number): [number, number, number, number] {
  const n = 2 ** INDEX_ZOOM;
  const lon = (px: number) => ((tx + px / extent) / n) * 360 - 180;
  const lat = (py: number) => {
    const m = Math.PI * (1 - (2 * (ty + py / extent)) / n);
    return (Math.atan(Math.sinh(m)) * 180) / Math.PI;
  };
  return [lon(x0), lat(y1), lon(x1), lat(y0)];
}
