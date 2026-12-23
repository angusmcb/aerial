// Footprint tiles for zooms 0-7, made from OAM's own footprint archive
// (global-data.pmtiles), thinned to favour recent imagery spread over the
// map (or, with --budget 0, keeping every footprint).
//
// OAM's archive thins its low zooms: z0 holds 4,655 of 22,928 footprints, z4
// 19,685, z7 22,851 (December 2026), so zoomed out the list and the dots
// miss images. Its z8 and up hold them all (z8: 22,918; z10: 22,921). This
// rebuilds z0-7 from the archive itself, so it needs no database or STAC
// crawl, and the viewer reads this file below z8 and OAM's from z8 up.
//
// Each footprint's outline is taken from the highest zoom (10 down to 0) at
// which one of its pieces spans its whole extent (the extent of all its z8
// and z10 pieces): a piece a tile cut would draw the cut as an edge here.
// Footprints never whole in one tile keep their extent's rectangle. Then for
// each zoom each outline is simplified to about half a tile unit, clipped to
// each tile it touches (with a buffer) and, where it would vanish, kept as a
// one-unit square, as OAM's tiles do. Properties are copied as they are.
//
// The COG and thumbnail URLs are most of a tile's bytes (about 100 characters
// each, unique to each image), so they are shortened as
// src/app/footprint-urls.json says, and the viewer expands them (oam.ts
// expandUrls): a known host prefix becomes '~i:', and a thumbnail made from
// the COG URL by a known rule becomes '=j'. Lossless; --full-urls skips it.
//
// Usage: node scripts/lowzoom_footprints.mjs <global-data.pmtiles> <out.pmtiles> [--max-zoom 7]
//   [--budget 1000] [--newest 100] [--grid 128] [--half-life 365] [--drop key,key] [--full-urls]
//   --drop leaves properties out below z8 (to compare tile sizes).
// Dependencies: those of the app (pmtiles, pbf, @mapbox/vector-tile).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { PMTiles, zxyToTileId } from 'pmtiles';
import { PbfReader, PbfWriter } from 'pbf';
import { VectorTile, classifyRings } from '@mapbox/vector-tile';
import URLS from '../src/app/footprint-urls.json' with { type: 'json' };

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const [input, output] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!input || !output) throw new Error('usage: lowzoom_footprints.mjs <in.pmtiles> <out.pmtiles> [--max-zoom 7] [--drop a,b]');
const MAX_ZOOM = Number(opt('--max-zoom', 7));
const DROP = new Set((opt('--drop', '') || '').split(',').filter(Boolean));
const FULL_URLS = args.includes('--full-urls');
// Thinning (see "which footprints each zoom keeps"): features per tile below
// MAX_ZOOM (0: keep every footprint), how many of each tile's newest always
// stay, and the grid the rest are spread over.
const BUDGET = Number(opt('--budget', 1000));
const NEWEST = Number(opt('--newest', 100));
const GRID = Number(opt('--grid', 128)); // a cell is 4 px of a 512 px tile
const HALF_LIFE_DAYS = Number(opt('--half-life', 365));
const LAYER = 'globalcoverage';

const THUMB_RULES = URLS.thumbnails.map(([re, to]) => (u) => u.replace(new RegExp(re), to));
function shortPrefix(u) {
  const i = URLS.prefixes.findIndex((p) => u.startsWith(p));
  return i < 0 ? u : `~${i}:${u.slice(URLS.prefixes[i].length)}`;
}
const urlCounts = { thumbByRule: 0, thumbByPrefix: 0, thumbAsIs: 0 };
function compactUrls(props) {
  if (FULL_URLS) return props;
  const out = { ...props };
  const cog = typeof props.uuid === 'string' ? props.uuid : null;
  if (cog) out.uuid = shortPrefix(cog);
  if (typeof props.thumbnail === 'string') {
    const j = cog ? THUMB_RULES.findIndex((r) => { const t = r(cog); return t !== cog && t === props.thumbnail; }) : -1;
    out.thumbnail = j >= 0 ? `=${j}` : shortPrefix(props.thumbnail);
    urlCounts[j >= 0 ? 'thumbByRule' : out.thumbnail !== props.thumbnail ? 'thumbByPrefix' : 'thumbAsIs']++;
  }
  return out;
}
const EXTENT = 4096;
const BUFFER = 64; // tile units around each tile kept when clipping
const SOURCE_ZOOMS = [...Array(11).keys()]; // 0-10

// ---------- read the source archive ----------
const fd = fs.openSync(input, 'r');
const archive = new PMTiles({
  getKey: () => input,
  getBytes: async (offset, length) => {
    const b = Buffer.alloc(length);
    fs.readSync(fd, b, 0, length, offset);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + length) };
  },
});
const header = await archive.getHeader();
const metadata = await archive.getMetadata();

/** id -> { props, pieces: Map<zoom, rings[][] in world units (0-1)> } */
const images = new Map();
let tilesRead = 0;
let prev = [];
for (const z of SOURCE_ZOOMS) {
  // Only children of tiles present a zoom up (z0: the one tile).
  const cand = z === 0 ? [[0, 0]] : prev.flatMap(([x, y]) => [[2 * x, 2 * y], [2 * x + 1, 2 * y], [2 * x, 2 * y + 1], [2 * x + 1, 2 * y + 1]]);
  const here = [];
  const scale = EXTENT * 2 ** z;
  for (const [x, y] of cand) {
    const t = await archive.getZxy(z, x, y);
    if (!t) continue;
    here.push([x, y]);
    tilesRead++;
    const layer = new VectorTile(new PbfReader(new Uint8Array(t.data))).layers[LAYER];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      const id = String(f.properties._id);
      let img = images.get(id);
      if (!img) images.set(id, (img = { props: f.properties, pieces: new Map() }));
      const rings = f.loadGeometry().map((r) => r.map((p) => [(x * EXTENT + p.x) / scale, (y * EXTENT + p.y) / scale]));
      const list = img.pieces.get(z) ?? [];
      list.push(rings);
      img.pieces.set(z, list);
    }
  }
  prev = here;
}
console.log(`read ${tilesRead} tiles (z0-${SOURCE_ZOOMS.at(-1)}), ${images.size} footprints`);

// ---------- one whole outline per footprint ----------
const bboxOf = (rings, into = [Infinity, Infinity, -Infinity, -Infinity]) => {
  for (const r of rings) for (const [x, y] of r) {
    if (x < into[0]) into[0] = x;
    if (y < into[1]) into[1] = y;
    if (x > into[2]) into[2] = x;
    if (y > into[3]) into[3] = y;
  }
  return into;
};
const fromZoom = {};
let rectangles = 0;
for (const img of images.values()) {
  // Its extent, from the finest zooms that hold it.
  const ext = [Infinity, Infinity, -Infinity, -Infinity];
  for (const z of [8, 10]) for (const rings of img.pieces.get(z) ?? []) bboxOf(rings, ext);
  if (!Number.isFinite(ext[0])) for (const list of img.pieces.values()) for (const rings of list) bboxOf(rings, ext);
  img.extent = ext;
  for (let z = 10; z >= 0 && !img.rings; z--) {
    const tol = 2 / (EXTENT * 2 ** z); // two of that zoom's tile units
    for (const rings of img.pieces.get(z) ?? []) {
      const b = bboxOf(rings);
      if (b[0] <= ext[0] + tol && b[1] <= ext[1] + tol && b[2] >= ext[2] - tol && b[3] >= ext[3] - tol) {
        img.rings = rings;
        fromZoom[z] = (fromZoom[z] ?? 0) + 1;
        break;
      }
    }
  }
  if (!img.rings) {
    rectangles++;
    const [x0, y0, x1, y1] = ext;
    img.rings = [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
  }
  img.props = compactUrls(img.props);
  img.polygons = classifyRings(img.rings.map((r) => r.map(([x, y]) => ({ x, y })))).map((poly) => poly.map((r) => r.map((p) => [p.x, p.y])));
  delete img.pieces;
}
console.log('outline taken from zoom:', fromZoom, `| extent rectangles: ${rectangles}`);
if (!FULL_URLS) console.log('thumbnails:', urlCounts);

// ---------- which footprints each zoom keeps ----------
// Every footprint at MAX_ZOOM; below it, each tile keeps at most BUDGET of
// those its zoom above kept, so a footprint seen at one zoom is there at
// every zoom in from it (nothing vanishes when zooming in). Each footprint
// belongs to the tile its middle is in. A tile keeps, in turn:
//   1. footprints big enough to draw as more than a dot (BIG units across);
//   2. its NEWEST newest, so a newest-first list over it starts right;
//   3. the rest by rounds over a GRID x GRID grid of the tile: each round
//      takes the best-scoring footprint left in every cell (cells in score
//      order), so every place with imagery keeps some before any place
//      keeps more. Score: recency (halving every HALF_LIFE_DAYS), and high
//      resolution (<= 1.5 m, the viewer's default filter) first.
const BIG = 32; // tile units: 4 px of a 512 px tile
const now = Date.now();
for (const img of images.values()) {
  const [x0, y0, x1, y1] = img.extent;
  img.cx = (x0 + x1) / 2;
  img.cy = (y0 + y1) / 2;
  img.size = Math.max(x1 - x0, y1 - y0); // world units
  const t = Date.parse(String(img.props.acquisition_end ?? ''));
  img.time = Number.isFinite(t) ? t : 0;
  const age = Number.isFinite(t) ? Math.max(0, (now - t) / 864e5) : 1e5;
  const gsd = typeof img.props.gsd === 'number' ? img.props.gsd : 99;
  img.score = 0.5 ** (age / HALF_LIFE_DAYS) * (gsd <= 1.5 ? 1 : 0.25);
}
const keptAt = [];
keptAt[MAX_ZOOM] = [...images.values()];
for (let z = MAX_ZOOM - 1; z >= 0; z--) {
  const n = 2 ** z;
  const byTile = new Map();
  for (const img of keptAt[z + 1]) {
    const tx = Math.min(n - 1, Math.floor(img.cx * n)), ty = Math.min(n - 1, Math.floor(img.cy * n));
    const k = ty * n + tx;
    (byTile.get(k) ?? byTile.set(k, []).get(k)).push(img);
  }
  const kept = [];
  for (const [k, list] of byTile) {
    if (!BUDGET || list.length <= BUDGET) {
      kept.push(...list);
      continue;
    }
    const tx = k % n, ty = Math.floor(k / n);
    const take = new Set();
    const bigAt = BIG / (EXTENT * n);
    for (const img of list) if (img.size >= bigAt) take.add(img);
    for (const img of [...list].sort((a, b) => b.time - a.time).slice(0, NEWEST)) take.add(img);
    // Cells, each best first.
    const cells = new Map();
    for (const img of list) {
      if (take.has(img)) continue;
      const cx = Math.min(GRID - 1, Math.floor((img.cx * n - tx) * GRID)), cy = Math.min(GRID - 1, Math.floor((img.cy * n - ty) * GRID));
      const c = cy * GRID + cx;
      (cells.get(c) ?? cells.set(c, []).get(c)).push(img);
    }
    const queues = [...cells.values()].map((q) => q.sort((a, b) => b.score - a.score));
    for (let round = 0; take.size < BUDGET; round++) {
      const picks = queues.filter((q) => q.length > round).map((q) => q[round]).sort((a, b) => b.score - a.score);
      if (!picks.length) break;
      for (const img of picks) {
        if (take.size >= BUDGET) break;
        take.add(img);
      }
    }
    kept.push(...take);
  }
  keptAt[z] = kept;
}
console.log('kept per zoom:', keptAt.map((l, z) => `z${z} ${l.length}`).join(', '));

// ---------- geometry helpers (tile units) ----------
function simplify(ring, tol) {
  // Douglas-Peucker, keeping the ring closed.
  if (ring.length <= 4) return ring;
  const keep = new Uint8Array(ring.length);
  keep[0] = keep[ring.length - 1] = 1;
  const stack = [[0, ring.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop();
    let best = -1, bi = -1;
    const [ax, ay] = ring[a], [bx, by] = ring[b];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = ring[i];
      let d;
      if (len2 === 0) d = (px - ax) ** 2 + (py - ay) ** 2;
      else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2;
      }
      if (d > best) (best = d), (bi = i);
    }
    if (best > t2) {
      keep[bi] = 1;
      stack.push([a, bi], [bi, b]);
    }
  }
  return ring.filter((_, i) => keep[i]);
}
function clipRing(ring, x0, y0, x1, y1) {
  // Sutherland-Hodgman against an axis-aligned box.
  const edges = [
    (p) => p[0] >= x0, (p) => p[0] <= x1, (p) => p[1] >= y0, (p) => p[1] <= y1,
  ];
  const cut = [
    (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])],
    (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])],
    (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0],
    (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1],
  ];
  let out = ring.slice(0, -1);
  for (let e = 0; e < 4 && out.length; e++) {
    const inp = out;
    out = [];
    for (let i = 0; i < inp.length; i++) {
      const a = inp[i], b = inp[(i + 1) % inp.length];
      const ain = edges[e](a), bin = edges[e](b);
      if (ain) out.push(a);
      if (ain !== bin) out.push(cut[e](a, b));
    }
  }
  return out.length ? [...out, out[0]] : [];
}
const signedArea = (r) => {
  let s = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
  return s / 2;
};
function dedupe(r) {
  const out = [];
  for (const p of r) if (!out.length || out.at(-1)[0] !== p[0] || out.at(-1)[1] !== p[1]) out.push(p);
  return out;
}

// ---------- MVT encoding ----------
const zigzag = (n) => (n << 1) ^ (n >> 31);
function encodeTile(features) {
  const keys = [], keyIdx = new Map(), values = [], valIdx = new Map();
  const index = (list, map, v, k) => {
    let i = map.get(k);
    if (i === undefined) map.set(k, (i = list.push(v) - 1));
    return i;
  };
  const pbf = new PbfWriter();
  pbf.writeMessage(3, (_, w) => {
    w.writeVarintField(15, 2);
    w.writeStringField(1, LAYER);
    for (const f of features) {
      w.writeMessage(2, (_, fw) => {
        const tags = [];
        for (const [k, v] of Object.entries(f.props)) {
          if (v === null || v === undefined) continue;
          tags.push(index(keys, keyIdx, k, k), index(values, valIdx, v, `${typeof v}:${v}`));
        }
        fw.writePackedVarint(2, tags);
        fw.writeVarintField(3, 3); // polygon
        const cmds = [];
        let cx = 0, cy = 0;
        for (const ring of f.rings) {
          const pts = ring.slice(0, -1);
          cmds.push((1 & 7) | (1 << 3), zigzag(pts[0][0] - cx), zigzag(pts[0][1] - cy));
          cx = pts[0][0], cy = pts[0][1];
          cmds.push((2 & 7) | ((pts.length - 1) << 3));
          for (let i = 1; i < pts.length; i++) {
            cmds.push(zigzag(pts[i][0] - cx), zigzag(pts[i][1] - cy));
            cx = pts[i][0], cy = pts[i][1];
          }
          cmds.push(7 | (1 << 3));
        }
        fw.writePackedVarint(4, cmds);
      });
    }
    for (const k of keys) w.writeStringField(3, k);
    for (const v of values)
      w.writeMessage(4, (_, vw) => {
        if (typeof v === 'string') vw.writeStringField(1, v);
        else if (typeof v === 'boolean') vw.writeBooleanField(7, v);
        else if (Number.isInteger(v)) v < 0 ? vw.writeSVarintField(6, v) : vw.writeVarintField(5, v);
        else vw.writeDoubleField(3, v);
      });
    w.writeVarintField(5, EXTENT);
  });
  return pbf.finish();
}

// ---------- tile each zoom ----------
const tiles = []; // { z, x, y, data }
const stats = [];
for (let z = 0; z <= MAX_ZOOM; z++) {
  const scale = EXTENT * 2 ** z;
  const n = 2 ** z;
  const perTile = new Map();
  let squares = 0;
  for (const img of keptAt[z]) {
    const props = Object.fromEntries(Object.entries(img.props).filter(([k]) => !DROP.has(k)));
    // In this zoom's world tile units, simplified.
    const polys = img.polygons.map((poly) => poly.map((r) => simplify(r.map(([x, y]) => [x * scale, y * scale]), 0.5)));
    const [ex0, ey0, ex1, ey1] = img.extent.map((v) => v * scale);
    const tx0 = Math.max(0, Math.floor((ex0 - BUFFER) / EXTENT)), tx1 = Math.min(n - 1, Math.floor((ex1 + BUFFER) / EXTENT));
    const ty0 = Math.max(0, Math.floor((ey0 - BUFFER) / EXTENT)), ty1 = Math.min(n - 1, Math.floor((ey1 + BUFFER) / EXTENT));
    for (let tx = tx0; tx <= tx1; tx++) for (let ty = ty0; ty <= ty1; ty++) {
      const ox = tx * EXTENT, oy = ty * EXTENT;
      const rings = [];
      for (const poly of polys) {
        poly.forEach((ring, ri) => {
          const local = ring.map(([x, y]) => [x - ox, y - oy]);
          const clipped = clipRing(local, -BUFFER, -BUFFER, EXTENT + BUFFER, EXTENT + BUFFER);
          if (clipped.length < 4) return;
          let r = dedupe(clipped.map(([x, y]) => [Math.round(x), Math.round(y)]));
          if (r.length < 4 || signedArea(r) === 0) return;
          // MVT: outer rings positive area (y down), holes negative.
          if ((signedArea(r) > 0) !== (ri === 0)) r = r.reverse();
          rings.push(r);
        });
      }
      if (!rings.length) {
        // Too small to draw at this zoom: a one-unit square, if its middle is in this tile.
        const mx = (ex0 + ex1) / 2 - ox, my = (ey0 + ey1) / 2 - oy;
        if (mx < 0 || my < 0 || mx >= EXTENT || my >= EXTENT) continue;
        const x = Math.floor(mx), y = Math.floor(my);
        rings.push([[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]].reverse());
        if (signedArea(rings[0]) < 0) rings[0].reverse();
        squares++;
      }
      const key = `${tx}/${ty}`;
      (perTile.get(key) ?? perTile.set(key, []).get(key)).push({ props, rings });
    }
  }
  let bytes = 0, largest = 0, feats = 0;
  for (const [key, features] of perTile) {
    const [x, y] = key.split('/').map(Number);
    const raw = encodeTile(features);
    const data = zlib.gzipSync(raw, { level: 9 });
    tiles.push({ z, x, y, data });
    bytes += raw.length;
    largest = Math.max(largest, raw.length);
    feats += features.length;
  }
  const ids = new Set();
  for (const features of perTile.values()) for (const f of features) ids.add(f.props._id);
  stats.push({ z, tiles: perTile.size, rawMB: +(bytes / 1e6).toFixed(1), largestKB: Math.round(largest / 1e3), gzipLargestKB: Math.round(Math.max(...tiles.filter((t) => t.z === z).map((t) => t.data.length)) / 1e3), features: feats, footprints: ids.size, squares });
}
console.table(stats);

// ---------- write PMTiles v3 ----------
function varint(buf, n) {
  while (n >= 0x80) {
    buf.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  buf.push(n);
}
for (const t of tiles) t.id = zxyToTileId(t.z, t.x, t.y);
tiles.sort((a, b) => a.id - b.id);
let offset = 0;
const entries = tiles.map((t) => {
  const e = { id: t.id, offset, length: t.data.length };
  offset += t.data.length;
  return e;
});
const dir = [];
varint(dir, entries.length);
let last = 0;
for (const e of entries) varint(dir, e.id - last), (last = e.id);
for (const _ of entries) varint(dir, 1); // run lengths
for (const e of entries) varint(dir, e.length);
entries.forEach((e, i) => varint(dir, i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length ? 0 : e.offset + 1));
const rootDir = zlib.gzipSync(Buffer.from(dir), { level: 9 });
if (127 + rootDir.length > 16384) throw new Error(`root directory too big (${rootDir.length} B); leaf directories not written`);
const meta = zlib.gzipSync(Buffer.from(JSON.stringify({
  ...metadata,
  vector_layers: (metadata.vector_layers ?? []).map((l) => ({ ...l, minzoom: 0, maxzoom: MAX_ZOOM, fields: Object.fromEntries(Object.entries(l.fields ?? {}).filter(([k]) => !DROP.has(k))) })),
  tilestats: undefined,
  generator: 'oam-viewer scripts/lowzoom_footprints.mjs',
  urls: FULL_URLS ? 'full' : 'compact (src/app/footprint-urls.json)',
  source: { etag: header.etag ?? null, numAddressedTiles: header.numAddressedTiles },
})));

const h = Buffer.alloc(127);
h.write('PMTiles', 0, 'ascii');
h.writeUInt8(3, 7);
const rootOff = 127, metaOff = rootOff + rootDir.length, dataOff = metaOff + meta.length;
const u64 = (v, at) => h.writeBigUInt64LE(BigInt(v), at);
u64(rootOff, 8); u64(rootDir.length, 16);
u64(metaOff, 24); u64(meta.length, 32);
u64(0, 40); u64(0, 48); // no leaf directories
u64(dataOff, 56); u64(offset, 64);
u64(entries.length, 72); u64(entries.length, 80); u64(entries.length, 88);
h.writeUInt8(1, 96); // clustered
h.writeUInt8(2, 97); // internal compression: gzip
h.writeUInt8(2, 98); // tile compression: gzip
h.writeUInt8(1, 99); // MVT
h.writeUInt8(0, 100); h.writeUInt8(MAX_ZOOM, 101);
h.writeInt32LE(-1800000000, 102); h.writeInt32LE(-850511287, 106);
h.writeInt32LE(1800000000, 110); h.writeInt32LE(850511287, 114);
h.writeUInt8(0, 118); h.writeInt32LE(0, 119); h.writeInt32LE(0, 123);

const out = fs.openSync(output, 'w');
for (const b of [h, rootDir, meta, ...tiles.map((t) => t.data)]) fs.writeSync(out, b);
fs.closeSync(out);
console.log(`wrote ${output}: ${entries.length} tiles, ${((dataOff + offset) / 1e6).toFixed(1)} MB`);
