// Removes the dark rim along the edge of imagery.
//
// nodata=0 makes TiTiler mask pixels that are exactly 0, but the pixels next
// to the empty area are rarely exactly 0: overviews averaged with the zeros,
// and lossy compression, leave a band a few pixels wide with values of about
// 1-10. Measured on a Vantor strip, 80-90% of pixels in the 1-2 px ring around
// the transparent area are below 30, against about 1% in the image interior.
//
// So: flood outward from the empty area through near-black pixels and make
// those transparent too. Two kinds of dark:
// - almost black (brightest channel <= 8): collar. Flooded without limit,
//   since some files' collar is tens of pixels wide (Satellogic's Bunia).
// - dark (9-28): the compression rim at the collar's edge, but also deep
//   terrain shadow (a SkySat image of Bhutan's mountains: a quarter of the
//   image is 16-28, only 5 pixels <= 8). Flooded only within RIM pixels of
//   empty or almost-black area, so it can't spread into shadows.
// Then peel and feather the edge by a pixel each (see below).
//
// The flood starts only from real empty area. Very dark image content (deep
// cloud shadow) can contain pixels that are exactly 0, which nodata=0 also
// makes transparent: small specks not touching the tile's edge are put back
// (they are black image pixels), so the flood can't spread from them through
// the rest of the shadow. Seen on Satellogic's Bunia image, where it cut a
// shadow-shaped hole in the middle of the image.
//
// Pure pixel work, no DOM or MapLibre: run in the cleaning workers
// (clean.worker.ts) and, for the rare palette check, on the main thread.

const BLACK = 8; // brightest channel at or below this counts as collar
const DARK = 28; // ... and at or below this as rim, near the collar
const RIM = 3; // how far (px) the rim reaches from collar or empty area
const SPECK = 0.01; // inner transparent patches smaller than this share of the tile are image

// Some files' empty surround is white instead (nodata=255 or a white
// palette index, see oam.ts setNodataValue): the same flood, mirrored, through near-white pixels.
export type Collar = 'black' | 'white';

export function cleanEdges(img: ImageData, collar: Collar = 'black', soften = true): void {
  const { data, width: w, height: h } = img;
  // Distance from the collar colour: the brightest channel for black. A
  // white collar can hold black blocks too ("Nakamiro Cathement Area",
  // Kampala: nodata=255 leaves them standing in the cleared surround), so
  // there it is the nearer of black and white.
  const black = (o: number) => Math.max(data[o], data[o + 1], data[o + 2]);
  const white = (o: number) => 255 - Math.min(data[o], data[o + 1], data[o + 2]);
  const off = collar === 'black' ? black : (o: number) => Math.min(black(o), white(o));
  const n = w * h;
  const queue = new Int32Array(n);
  let tail = 0;
  // Transparent patches: keep those touching the tile's edge or big enough to
  // be a real gap; seed the flood from them, restore the rest.
  const seen = new Uint8Array(n);
  const patch = new Int32Array(n);
  for (let start = 0; start < n; start++) {
    if (seen[start] || data[start * 4 + 3] !== 0) continue;
    let ph = 0;
    let pt = 0;
    let edge = false;
    patch[pt++] = start;
    seen[start] = 1;
    while (ph < pt) {
      const i = patch[ph++];
      const x = i % w;
      const y = (i - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      const take = (j: number) => {
        if (!seen[j] && data[j * 4 + 3] === 0) {
          seen[j] = 1;
          patch[pt++] = j;
        }
      };
      if (x > 0) take(i - 1);
      if (x < w - 1) take(i + 1);
      if (y > 0) take(i - w);
      if (y < h - 1) take(i + w);
    }
    if (edge || pt >= n * SPECK) for (let k = 0; k < pt; k++) queue[tail++] = patch[k];
    else for (let k = 0; k < pt; k++) data[patch[k] * 4 + 3] = 255;
  }
  if (tail === 0 || tail === n) return; // fully opaque or fully empty
  // Breadth-first, so each pixel is reached at its shortest rim distance.
  const dist = new Uint8Array(n); // px of rim since the last collar/empty pixel
  let head = 0;
  while (head < tail) {
    const i = queue[head++];
    const x = i % w;
    const y = (i - x) / w;
    const visit = (j: number) => {
      const o = j * 4;
      if (data[o + 3] === 0) return;
      const m = off(o);
      if (m > DARK) return;
      if (m > BLACK) {
        if (dist[i] >= RIM) return;
        dist[j] = dist[i] + 1;
      }
      data[o + 3] = 0;
      queue[tail++] = j;
    };
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (y > 0) visit(i - w);
    if (y < h - 1) visit(i + w);
  }
  // The outermost remaining pixels are part image, part black (brighter than
  // DARK but still visibly darker: 72 vs 111 on one Vantor strip), which
  // reads as a dark outline. Peel one pixel, then fade the next to half so
  // the stair-steps of a slanted edge look smoother.
  if (!soften) return bleed(data, w, h);
  edgeRing(data, w, h, 0);
  edgeRing(data, w, h, 128);
}

/**
 * Give every transparent pixel next to the image its neighbour's colour,
 * opaque: the map samples between pixels, so an edge fades over a pixel,
 * and where two images meet exactly (Planet scenes cut from one strip)
 * the two fades left a pale hairline of basemap. A pixel more of each
 * overlaps the other's fade.
 */
function bleed(data: Uint8ClampedArray, w: number, h: number): void {
  const add: number[] = [];
  const solid = (j: number) => data[j * 4 + 3] === 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (data[i * 4 + 3] !== 0) continue;
      const j = x > 0 && solid(i - 1) ? i - 1 : x < w - 1 && solid(i + 1) ? i + 1 : y > 0 && solid(i - w) ? i - w : y < h - 1 && solid(i + w) ? i + w : -1;
      if (j >= 0) add.push(i, j);
    }
  }
  for (let k = 0; k < add.length; k += 2) {
    const o = add[k] * 4;
    const p = add[k + 1] * 4;
    data[o] = data[p];
    data[o + 1] = data[p + 1];
    data[o + 2] = data[p + 2];
    data[o + 3] = 255;
  }
}

/** Set the alpha of every visible pixel that touches a transparent one. */
function edgeRing(data: Uint8ClampedArray, w: number, h: number, alpha: number): void {
  const ring: number[] = [];
  const clear = (j: number) => data[j * 4 + 3] === 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (clear(i)) continue;
      if ((x > 0 && clear(i - 1)) || (x < w - 1 && clear(i + 1)) || (y > 0 && clear(i - w)) || (y < h - 1 && clear(i + w))) ring.push(i);
    }
  }
  for (const i of ring) data[i * 4 + 3] = Math.min(data[i * 4 + 3], alpha);
}

/** Grey index (R = G = B) -> its colour; alpha stays. */
export function applyPalette(img: ImageData, pal: Uint8Array): void {
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const k = d[i] * 3;
    d[i] = pal[k];
    d[i + 1] = pal[k + 1];
    d[i + 2] = pal[k + 2];
  }
}

/** Clean a TiTiler image's pixels (already coloured, if a palette image).
 * `url` says how it was asked for (nodata=255: white collar). */
export function cleanPixels(img: ImageData, url: string, palette: boolean): void {
  // Palette images skip the flood: they arrive lossless with exact indices
  // and TiTiler has already cut out the surround's index, while their dark
  // colours (forest at 15,23,7) would flood like a black collar and cut
  // notches into the image ("Urb. Usuri - Santa Cruz").
  // Without nodata (Planet, OAM files with an alpha band) the file's own
  // mask makes the edge: its outermost pixels are clean image, not part
  // black, so they aren't peeled (that left a 3 px gap where two Planet
  // scenes cut from one strip meet exactly) but bled a pixel outward.
  if (!palette) cleanEdges(img, /[?&]nodata=255\b/.test(url) ? 'white' : 'black', /[?&]nodata=/.test(url));
}

// ---------- Cutting the map's imagery to the source's outline ----------
// The cleaned edge is pixel-exact, so it shows each pixel's step: a strip
// whose side drifts by a pixel over its length gets a visible jog, worst on
// the 512 px placeholder (below zoom 10 one of its pixels covers about 3
// screen pixels; Vantor's DRC strips are 35-150 px wide). Where the source
// publishes the image's outline, the tiles and placeholder are cut to it,
// drawn antialiased and moved in by one pixel of the image being cut, so
// the outline rather than the pixel steps is the edge. On 12 Vantor scenes
// in the DRC this cut 0.2-3.4% of the image (the WV02 strips' outlines
// start about 2 km below their first rows); Planet and recent OAM, 0-0.1%.
// Where the outline runs outside the pixels, the pixels' own edge stays.
//
// Outlines are only good to a few metres: two Planet scenes cut from one
// strip share an outline edge, a straight line between corners, while
// their pixels meet along a line that bows up to 5 m away from it. Cut
// exactly, that left a gap. So pixels up to TOLERANCE metres outside the
// outline stay: zoomed in, the pixels' own edge shows there; zoomed out,
// where that is under a pixel, the outline is still the edge.
const TOLERANCE = 10; // metres

export interface Clip {
  bbox: [number, number, number, number];
  outline: GeoJSON.Polygon | GeoJSON.MultiPolygon;
}

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360));

/** `canvas` (a TiTiler tile or a Web Mercator preview of the item) cut to
 * the clip's outline; unchanged if `url` is neither. */
export function clipTo(canvas: OffscreenCanvas, clip: Clip, url: string): OffscreenCanvas {
  const { width: w, height: h } = canvas;
  let toPx: (lng: number, lat: number) => [number, number];
  let mpp: number; // metres per pixel of `canvas`
  let k = 1; // drawn this many times larger, so the cut edge is finer than the pixels
  const tile = /\/tiles\/WebMercatorQuad\/(\d+)\/(\d+)\/(\d+)/.exec(url);
  if (tile) {
    const [z, x, y] = tile.slice(1).map(Number);
    const n = 2 ** z;
    toPx = (lng, lat) => [(((lng + 180) / 360) * n - x) * w, (((1 - mercY(lat) / Math.PI) / 2) * n - y) * h];
    const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
    mpp = (40075016.7 * Math.cos(lat)) / (n * w);
  } else if (/\/preview\b.*[?&]dst_crs=EPSG:3857/.test(url)) {
    // Drawn on the map over the bbox (mapview.ts setPlaceholder).
    const [west, south, east, north] = clip.bbox;
    const top = mercY(north);
    const span = top - mercY(south);
    toPx = (lng, lat) => [((lng - west) / (east - west)) * w, ((top - mercY(lat)) / span) * h];
    mpp = ((east - west) * 111320 * Math.cos((((south + north) / 2) * Math.PI) / 180)) / w;
    k = Math.max(1, Math.min(4, Math.floor(2048 / Math.max(w, h))));
  } else return canvas;

  const path = new Path2D();
  const polys = clip.outline.type === 'Polygon' ? [clip.outline.coordinates] : clip.outline.coordinates;
  for (const rings of polys)
    for (const ring of rings)
      ring.forEach(([lng, lat], i) => {
        const [px, py] = toPx(lng, lat);
        if (i) path.lineTo(px * k, py * k);
        else path.moveTo(px * k, py * k);
      });

  const mask = new OffscreenCanvas(w * k, h * k);
  const m = mask.getContext('2d')!;
  m.fill(path, 'evenodd');
  // Out by TOLERANCE. The placeholder (whose pixels can each cover several
  // screen pixels) less one of its pixels: zoomed out, in by up to a pixel,
  // so the outline and not the pixel steps is the edge. Tiles at least half
  // a pixel out: two images cut exactly at a shared edge each fade over it
  // (antialiasing), leaving a dotted hairline of basemap between them.
  const grow = tile ? Math.max(0.5, TOLERANCE / mpp) : TOLERANCE / mpp - 1;
  m.globalCompositeOperation = grow > 0 ? 'source-over' : 'destination-out';
  const width = 2 * Math.min(Math.abs(grow), grow > 0 ? Infinity : 1) * k;
  if (width > 0) {
    m.lineWidth = width;
    m.lineJoin = 'round';
    m.stroke(path);
  }

  const out = k === 1 ? canvas : new OffscreenCanvas(w * k, h * k);
  const ctx = out.getContext('2d')!;
  if (k > 1) {
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, 0, 0, w * k, h * k);
  }
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  return out;
}

// ---------- the image's frame ----------
export function frameOf({ data: d, width: w, height: h }: ImageData): number[][] {
  const out: number[][] = [];
  const look = (x: number, y: number) => {
    const o = (y * w + x) * 4;
    out.push([d[o], d[o + 1], d[o + 2], d[o + 3]]);
  };
  // Clockwise round the frame, so runs along it are contiguous.
  for (let x = 0; x < w; x++) look(x, 0);
  for (let y = 1; y < h; y++) look(w - 1, y);
  for (let x = w - 2; x >= 0; x--) look(x, h - 1);
  for (let y = h - 2; y > 0; y--) look(0, y);
  return out;
}

/** Longest unbroken run round the frame of opaque pixels passing `test`
 * (wrapping; transparent pixels neither break nor count), as a share of
 * the opaque frame; 0 if the frame is mostly transparent. */
export function frameRun(px: number[][], test: (p: number[]) => boolean): number {
  const opaque = px.filter((p) => p[3]).length;
  if (opaque < 0.1 * px.length) return 0;
  let best = 0;
  let run = 0;
  for (let k = 0; k < 2 * px.length && best < opaque; k++) {
    const p = px[k % px.length];
    if (!p[3]) continue;
    run = test(p) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return Math.min(best, opaque) / opaque;
}

/**
 * Whether an image's empty surround is white. Such files mark nothing as
 * empty (nodata None), so with nodata=0 the white collar draws as part of
 * the image: about half of the Bolivian drone mosaics in OAM, and some
 * around Kampala. The sign: one unbroken run of near-white (all channels
 * >= 250; WebP turns 255 into 253-255) along at least 15% of the preview's
 * opaque frame. Not a share of the whole frame: "Nakamiro Cathement Area"
 * touches its bounding box on three sides, and its white side is 36%. A
 * bright roof or cloud reaching the edge is patchy, not one long run.
 */
export function whiteFrame(img: ImageData): boolean {
  // Opaque pixels only: the preview is warped to Web Mercator, and much of
  // its frame can be transparent corners (three quarters, on Viacha).
  const px = frameOf(img);
  return frameRun(px, (p) => Math.min(p[0], p[1], p[2]) >= 250) >= 0.15;
}
