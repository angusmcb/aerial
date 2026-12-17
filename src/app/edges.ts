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
import { addProtocol } from 'maplibre-gl';
import { titilerFetch } from '../stac';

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

/**
 * `clean+https://…` loads the image, cleans its edges and hands MapLibre an
 * ImageBitmap. Used for TiTiler tiles and the placeholder.
 */
addProtocol('clean+https', async (params, abort) => {
  const url = params.url.replace(/^clean\+/, '');
  const clip = clipFor(url);
  const res = await titilerFetch(url, { signal: abort.signal });
  // TiTiler answers 404 for tiles outside the image: an empty tile, not an error.
  if (res.status === 404 || res.status === 204) return { data: await createImageBitmap(new ImageData(1, 1)) };
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${params.url}`);
  const canvas = await cleanBlob(await res.blob(), url);
  const c = await clip;
  return { data: await createImageBitmap(c ? clipTo(canvas, c, url) : canvas) };
});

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
const clips = new Map<string, Promise<Clip | null>>();
/** Cut this item's map imagery to `clip` once it resolves (null: don't). */
export function setClip(itemId: string, clip: Promise<Clip | null>): void {
  clips.set(itemId, clip.catch(() => null));
}
/** The item's clip, waiting up to 4 s for its STAC item; else uncut. */
function clipFor(url: string): Promise<Clip | null> {
  const p = clips.get(itemOf(url));
  if (!p) return Promise.resolve(null);
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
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

// Colour tables of palette images (palette.ts), by item ID.
const palettes = new Map<string, Uint8Array>();
export function registerPalette(itemId: string, rgb: Uint8Array): void {
  palettes.set(itemId, rgb);
}
const itemOf = (url: string) => /\/items\/([^/]+)\//.exec(url)?.[1] ?? '';

/** Decode, colour (palette images) and clean a TiTiler image. `url` says
 * which image it is and how it was asked for (nodata=255: white collar). */
export async function cleanBlob(blob: Blob, url = ''): Promise<OffscreenCanvas> {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const pal = palettes.get(itemOf(url));
  if (pal) {
    // Grey index (R = G = B) -> its colour; alpha stays.
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const k = d[i] * 3;
      d[i] = pal[k];
      d[i + 1] = pal[k + 1];
      d[i + 2] = pal[k + 2];
    }
  }
  // Palette images skip the flood: they arrive lossless with exact indices
  // and TiTiler has already cut out the surround's index, while their dark
  // colours (forest at 15,23,7) would flood like a black collar and cut
  // notches into the image ("Urb. Usuri - Santa Cruz").
  // Without nodata (Planet, OAM files with an alpha band) the file's own
  // mask makes the edge: its outermost pixels are clean image, not part
  // black, so they aren't peeled (that left a 3 px gap where two Planet
  // scenes cut from one strip meet exactly) but bled a pixel outward.
  if (!pal) cleanEdges(img, /[?&]nodata=255\b/.test(url) ? 'white' : 'black', /[?&]nodata=/.test(url));
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// ---------- <img> elements in the sidebar ----------
// The list thumbnails and the details image get the same treatment as the
// map: write them as <img data-clean-src="…"> and call observeCleanImages.
// Each is fetched and cleaned when it scrolls into view, once per URL.

const cleanedUrls = new Map<string, Promise<string>>();
const ready = new Map<string, string>(); // finished ones, for a synchronous src
function cleanedObjectUrl(url: string): Promise<string> {
  let p = cleanedUrls.get(url);
  if (!p) {
    p = (async () => {
      const res = await titilerFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const canvas = await cleanBlob(await res.blob(), url);
      const objectUrl = URL.createObjectURL(await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 }));
      ready.set(url, objectUrl);
      return objectUrl;
    })();
    p.catch(() => cleanedUrls.delete(url)); // retry next time
    cleanedUrls.set(url, p);
  }
  return p;
}

/**
 * Serve `url` (as an <img data-clean-src>) from an image already being
 * fetched and cleaned elsewhere, scaled down to `maxSize`: the list
 * thumbnails come from the map prefetch, so they are ready before the list
 * is shown and aren't downloaded twice. No-op if `url` is already cached.
 */
export function provideClean(url: string, source: Promise<OffscreenCanvas>, maxSize: number): void {
  if (cleanedUrls.has(url)) return;
  const p = (async () => {
    const src = await source;
    const scale = Math.min(1, maxSize / Math.max(src.width, src.height));
    const small = new OffscreenCanvas(Math.max(1, Math.round(src.width * scale)), Math.max(1, Math.round(src.height * scale)));
    const ctx = small.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, small.width, small.height);
    const objectUrl = URL.createObjectURL(await small.convertToBlob({ type: 'image/webp', quality: 0.9 }));
    ready.set(url, objectUrl);
    return objectUrl;
  })();
  p.catch(() => cleanedUrls.delete(url)); // the card then fetches its own
  cleanedUrls.set(url, p);
}

/** Where a thumbnail can come from instead of its own download: the
 * prefetch's placeholder for the same image (items.ts), started on demand. */
let thumbnailSource: ((url: string) => Promise<OffscreenCanvas> | undefined) | undefined;
let thumbnailSize = 0;
export function setThumbnailSource(source: (url: string) => Promise<OffscreenCanvas> | undefined, maxSize: number): void {
  thumbnailSource = source;
  thumbnailSize = maxSize;
}

const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target as HTMLImageElement;
      io.unobserve(img);
      const url = img.dataset.cleanSrc!;
      const shared = cleanedUrls.has(url) ? undefined : thumbnailSource?.(url);
      if (shared) provideClean(url, shared, thumbnailSize);
      // If the shared placeholder fails (its job dropped), fetch our own.
      cleanedObjectUrl(url)
        .catch(() => (shared ? cleanedObjectUrl(url) : Promise.reject(new Error('failed'))))
        .then((u) => img.dataset.cleanSrc === url && (img.src = u))
        .catch(() => {
          if (img.dataset.cleanSrc !== url) return;
          // Fall back to the raw image; if TiTiler can't render it either
          // (it answers 500 for some files), show an empty tile, not a broken icon.
          img.onerror = () => img.classList.add('failed');
          img.src = url;
        });
    }
  },
  // Relative to the sidebar's scrolling list (a margin on the window would
  // not reach cards scrolled out of the list): the cards on screen and about
  // two more, since each card's thumbnail starts its image's whole prefetch
  // (items.ts). Was 1400 px, about 15 cards ahead.
  { root: document.getElementById('content'), rootMargin: '200px 0px' },
);

export function observeCleanImages(root: ParentNode): void {
  root.querySelectorAll<HTMLImageElement>('img[data-clean-src]:not([src])').forEach((img) => {
    // Already cleaned: set it now, before the next paint, so a re-rendered
    // panel never shows an empty frame.
    const done = ready.get(img.dataset.cleanSrc!);
    if (done) img.src = done;
    else io.observe(img);
  });
}

export const cleaned = (url: string) => `clean+${url}`;
