// Per-image facts that the footprint tiles don't carry, fetched ahead of
// clicks for every image in view so selecting any of them is instant:
//  - exact bbox (batched STAC searches)
//  - how the COG marks nodata (TiTiler /info: Mask, Alpha, Nodata or None)
//  - the 512 px map placeholder, warmed into the browser cache
import { PREVIEW_URL, STAC_URL, titilerFetch } from '../stac';
import { cleanBlob, provideClean, registerPalette, setThumbnailSource } from './edges';
import { isPaletteImage, nodataValueOf, previewUrl, setBands, setNodataValue, setPaletteImage, setRescale, type Footprint } from './oam';
import { fetchPalette } from './palette';

type Bbox = [number, number, number, number];
type NodataType = 'Mask' | 'Alpha' | 'Nodata' | 'None';

/** Parallel prefetch jobs. TiTiler is behind CloudFront (HTTP/2), so this is
 * about not crowding the selected image's tiles, not connection limits. */
const CONCURRENCY = 6;

const key = (f: Footprint) => `${f.collection}/${f.id}`;
const bboxes = new Map<string, Bbox>();
const resolvedTypes = new Map<string, NodataType | null>();
const done = new Set<string>(); // fully warmed

/**
 * Whether to ask TiTiler to treat 0 as nodata. Without it, empty areas that
 * nothing marks as empty show as black.
 *  - Planet ships an alpha band: never.
 *  - An internal mask is not enough: some Vantor files report one that
 *    doesn't cover their black border (1030010129A7DF00: no pixel of the
 *    placeholder masked, 2,513 exactly-0 border pixels). So only an alpha
 *    band, from TiTiler's /info, turns nodata=0 off; until /info answers,
 *    nodata=0, as imagery.hotosm.org does.
 * The near-black rim left next to the masked area is cleared in edges.ts.
 */
/** The list card's thumbnail (a cache key: the image is made by runJob when
 * prefetched, else fetched at this URL when the card scrolls into view). */
const CARD_THUMB = 144; // covers the 72 px slot on high-density screens
export function cardThumbUrl(f: Footprint): string {
  return previewUrl(f, CARD_THUMB, false, staticNodata(f));
}

export function staticNodata(f: Footprint): boolean {
  return f.collection !== 'planet-opendata';
}

function nodataFromType(f: Footprint, t: NodataType | null): boolean {
  if (!staticNodata(f)) return false;
  return t !== 'Alpha';
}

const inflightInfo = new Map<string, Promise<NodataType | null>>();
function infoRequest(f: Footprint): Promise<NodataType | null> {
  if (resolvedTypes.has(key(f))) return Promise.resolve(resolvedTypes.get(key(f))!);
  let p = inflightInfo.get(key(f));
  if (!p) {
    const url = `${PREVIEW_URL}/collections/${f.collection}/items/${f.id}/info?assets=${f.assetName}`;
    p = titilerFetch(url)
      .then(async (r) => {
        if (r.status === 500) await flagIfUnreadable(f, r); // see "broken files"
        return r.ok ? r.json() : null;
      })
      .then(async (j) => {
        const info = j?.[f.assetName];
        let t = (info?.nodata_type as NodataType) ?? null;
        // An alpha band that isn't 8-bit masks every pixel in TiTiler: float
        // (multispectral exports: "Bad Wurzach", "montville v2") and uint16
        // ("Chongwe"). nodata=0 instead.
        if (t === 'Alpha' && info.dtype !== 'uint8') t = 'Nodata';
        // The item's own render settings (STAC "renders") win, but their
        // bidx is ignored by this TiTiler's STAC endpoints: turn it into an
        // expression where it matters (oam.ts drops the bidx).
        const own = f.renderParams ? new URLSearchParams(f.renderParams) : null;
        const ownBidx = own?.getAll('bidx') ?? [];
        const bands = !info ? null : ownBidx.length && info.count > 3 ? ownBidx.map((i) => `b${i}`).join(';') : bandExpression(info);
        if (bands) setBands(f, bands);
        if (info?.dtype && !own?.has('rescale') && (info.dtype !== 'uint8' || bands) && (!own || bands)) await fetchRescale(f, info.dtype, bands);
        else if (bands) for (const cb of renderListeners) cb(f); // (fetchRescale tells them otherwise)
        if (info?.count === 1 && info.colorinterp?.[0] === 'palette' && f.cogUrl && !f.renderParams) await usePalette(f, f.cogUrl);
        resolvedTypes.set(key(f), t);
        return t;
      })
      .catch(() => null)
      .finally(() => inflightInfo.delete(key(f)));
    inflightInfo.set(key(f), p);
  }
  return p;
}

interface Info {
  dtype: string;
  count: number;
  colorinterp?: string[];
  band_descriptions?: [string, string][];
}

/**
 * The bands to draw when a file has more than red, green, blue and alpha,
 * as a TiTiler expression; null when TiTiler's default is right. Without
 * it, a 4th band that isn't alpha (near-infrared: SkyFi "Training data Goa",
 * the Denver Regional Aerial Photography set) goes into JPEG tiles as CMYK
 * and makes WebP/PNG previews fail ("Could not encode array of shape (4,…)").
 * Bands are named by colour interpretation, else description ("Red",
 * "NIR"), else assumed to start red, green, blue. No blue but near-infrared
 * (MicaSense-style Red/Green/NIR/RedEdge): standard false colour, NIR-red-green.
 */
function bandExpression(info: Info): string | null {
  const n = info.count;
  if (!(n > 3)) return null;
  const names = Array.from({ length: n }, (_, i) => {
    const ci = info.colorinterp?.[i];
    if (ci && ci !== 'gray' && ci !== 'undefined') return ci;
    const d = (info.band_descriptions?.[i]?.[1] ?? '').toLowerCase();
    return d === 'near-infrared' || d === 'near infrared' ? 'nir' : d;
  });
  if (n === 4 && names[3] === 'alpha') return null;
  const at = (c: string) => names.indexOf(c) + 1;
  const [r, g, b, nir] = [at('red'), at('green'), at('blue'), at('nir')];
  const pick = r && g && b ? [r, g, b] : r && g && nir ? [nir, r, g] : [1, 2, 3];
  return pick.map((i) => `b${i}`).join(';');
}

/**
 * A stretch for a file that isn't 8-bit, from band statistics of a small
 * overview: each band's 2nd percentile to its 98th. Per band, not shared:
 * raw satellite values carry haze that lifts blue far above red (Goa: blue's
 * 2nd percentile 893, red's 452), which a shared range turns into a blue
 * cast. Where the 98th is the sensor maximum (clouds and glare saturate
 * 5-10% of some DigitalGlobe scenes), see below. An 8-bit file drawn through
 * an expression needs 0,255 spelled out: TiTiler otherwise stretches the
 * expression's float result to grey.
 */
async function fetchRescale(f: Footprint, dtype: string, bands: string | null): Promise<void> {
  const publish = (r: string[]) => {
    setRescale(f, r);
    for (const cb of renderListeners) cb(f);
  };
  if (dtype === 'uint8') return publish(['0,255']);
  try {
    const expr = bands ? `&expression=${encodeURIComponent(bands)}` : '';
    const r = await titilerFetch(`${PREVIEW_URL}/collections/${f.collection}/items/${f.id}/statistics?assets=${f.assetName}${expr}&max_size=256&nodata=0&p=2&p=50&p=90&p=98`);
    if (!r.ok) return;
    const stats = (Object.values(await r.json()) as Array<Record<string, number | null>>).slice(0, 3); // RGB; a 4th is often alpha
    const ranges: string[] = [];
    for (const s of stats) {
      const [p2, p50, p90, p98, max] = [s.percentile_2, s.percentile_50, s.percentile_90, s.percentile_98, s.max];
      if (p2 == null || p50 == null || p90 == null || p98 == null || max == null) return;
      // When the top is saturated, even the 90th percentile can land on cloud
      // edges (937 on a scene whose ground is 30-100), leaving the ground black;
      // cap at 4x the median so the ground sits mid-grey and clouds go white.
      const hi = p98 >= max ? Math.min(p90, 4 * p50) : p98;
      if (!(hi > p2)) return;
      ranges.push(`${num(p2)},${num(hi)}`);
    }
    if (ranges.length) publish(ranges);
  } catch {
    /* no stretch: the image just renders dark */
  }
}

/** Short but exact enough: reflectance files run 0-0.1. */
const num = (v: number) => (Math.abs(v) >= 100 ? String(Math.round(v)) : String(Number(v.toPrecision(4))));

/** A palette image: read its colour table, then switch it to PNG + colour. */
async function usePalette(f: Footprint, cogUrl: string): Promise<void> {
  try {
    const pal = await fetchPalette(cogUrl);
    if (!pal) return;
    registerPalette(f.id, pal);
    setPaletteImage(f); // previews and tiles now come as PNG
    // Which index is the empty surround: the one filling the preview's
    // opaque frame, if its colour is white or black. Otherwise nothing is
    // treated as empty (nodata=0 would cut out whatever colour index 0 is:
    // holes in "Urb. Usuri - Santa Cruz", whose white is index 225).
    const r = await titilerFetch(previewUrl(f, 256, true, false));
    const idx = r.ok ? await frameIndex(await r.blob()) : null;
    const c = idx === null ? null : [pal[idx * 3], pal[idx * 3 + 1], pal[idx * 3 + 2]];
    const plain = c && (Math.min(...c) >= 250 || Math.max(...c) <= 5);
    setNodataValue(f, plain ? idx : null);
    for (const cb of renderListeners) cb(f);
  } catch {
    /* stays grey */
  }
}

async function framePixels(blob: Blob): Promise<number[][]> {
  const bm = await createImageBitmap(blob);
  const c = new OffscreenCanvas(bm.width, bm.height);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bm, 0, 0);
  bm.close();
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const { width: w, height: h } = c;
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
function frameRun(px: number[][], test: (p: number[]) => boolean): number {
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

/** A palette preview's surround index: the commonest index on its frame,
 * if it runs unbroken along 15% of it (see whiteFrame). */
async function frameIndex(blob: Blob): Promise<number | null> {
  const px = await framePixels(blob);
  const counts = new Map<number, number>();
  for (const p of px) if (p[3]) counts.set(p[0], (counts.get(p[0]) ?? 0) + 1);
  if (!counts.size) return null;
  const [idx] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return frameRun(px, (p) => p[0] === idx) >= 0.15 ? idx : null;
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
async function whiteFrame(blob: Blob): Promise<boolean> {
  // Opaque pixels only: the preview is warped to Web Mercator, and much of
  // its frame can be transparent corners (three quarters, on Viacha).
  const px = await framePixels(blob);
  return frameRun(px, (p) => Math.min(p[0], p[1], p[2]) >= 250) >= 0.15;
}

const renderListeners = new Set<(f: Footprint) => void>();
/** Called when an image's render URL changes (a stretch was found). */
export function onRenderChange(cb: (f: Footprint) => void): void {
  renderListeners.add(cb);
}

/** Nodata choice for f, waiting at most `waitMs` for /info before falling back. */
export async function nodataFor(f: Footprint, waitMs = 800): Promise<boolean> {
  if (!staticNodata(f)) return false;
  // Waited for even with the item's own render settings: /info also picks
  // the bands (bandExpression), without which some previews fail.
  const t = await Promise.race([infoRequest(f), new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
  return f.renderParams ? true : nodataFromType(f, t);
}

export function cachedBbox(f: Footprint): Bbox | undefined {
  return bboxes.get(key(f));
}

let onBounds: ((f: Footprint) => void) | undefined;
export function onBbox(callback: (f: Footprint) => void): void {
  onBounds = callback;
}

export function rememberBbox(f: Footprint, bbox: Bbox): void {
  bboxes.set(key(f), bbox);
  onBounds?.(f);
  emitShape(key(f));
}

// Repeated list renders can overlap an entire sequence of batches.
const pendingBounds = new Set<string>();
/** m², from STAC, for images whose source outline is their pixels. */
const footprintAreas = new Map<string, number>();
const sourceOutlines = new Set<string>();
/** Whether STAC says OAM's footprint is the image's own outline (not its
 * bounding box): known once its bbox is. */
export function hasSourceOutline(f: Footprint): boolean {
  return sourceOutlines.has(key(f));
}
export async function fetchBboxes(list: Footprint[]): Promise<void> {
  const missing = list.filter((f) => !bboxes.has(key(f)) && !pendingBounds.has(key(f)));
  for (const f of missing) pendingBounds.add(key(f));
  for (let i = 0; i < missing.length; i += 50) {
    const batch = missing.slice(i, i + 50);
    const ids = batch.map((f) => f.id).join(',');
    const cols = [...new Set(batch.map((f) => f.collection))].join(',');
    try {
      const fields = 'id,bbox,collection,properties.oam:footprint_area,properties.oam:footprint_source';
      const r = await fetch(`${STAC_URL}/search?ids=${encodeURIComponent(ids)}&collections=${cols}&limit=${batch.length}&fields=${fields}`);
      if (!r.ok) continue;
      const requested = new Map(batch.map(f => [key(f), f]));
      for (const feat of (await r.json()).features ?? []) {
        const f = requested.get(`${feat.collection}/${feat.id}`);
        if (!f) continue;
        // OAM's area of the image's own outline ("mask"); not of a bounding
        // box ("bbox", or older uploads, which say nothing).
        const area = feat.properties?.['oam:footprint_area'];
        const outline = feat.properties?.['oam:footprint_source'] === 'mask';
        if (outline) sourceOutlines.add(key(f));
        if (outline && typeof area === 'number' && area > 0) footprintAreas.set(key(f), area);
        if (feat.bbox?.length === 4) rememberBbox(f, feat.bbox);
      }
    } catch {
      /* prefetch is best-effort */
    } finally {
      for (const f of batch) pendingBounds.delete(key(f));
    }
  }
}

// ---------- job queue ----------
// One job per image: /info, then the placeholder that depends on its answer.
// Only for images about to be looked at: a card on screen in the list
// (prefetch() offers the list; its card's thumbnail starts the job, see
// list thumbnails below), the images either side of the selected one, and
// one hovered (prefetchFirst). The list as a whole isn't warmed: the first
// 40 of it were 40-60 TiTiler requests (about 1.4 MB) per view, mostly for
// images nobody opened (the newest list on the globe spans the world).
interface Job {
  key: string;
  f: Footprint;
}
let queue: Job[] = [];
const running = new Set<string>();

// fetch(), not <img>: MapLibre requests the placeholder in CORS mode, and a
// cached no-CORS copy is what broke the S3 thumbnails.
function fetchPreview(f: Footprint, url: string, signal?: AbortSignal): Promise<Blob> {
  return titilerFetch(url, { signal }).then((r) => {
    if (r.ok) return r.blob();
    // TiTiler answers 500 when it can't read the file (a truncated TIFF:
    // "Failed to read directory at offset …"); gateway errors are 502-504.
    if (r.status === 500) void flagIfUnreadable(f, r);
    return Promise.reject(new Error(`HTTP ${r.status}`));
  });
}

/** Each running job's cleaned placeholder, for the list thumbnails. */
const jobCanvases = new Map<string, Promise<OffscreenCanvas>>();

function runJob(f: Footprint): Promise<void> {
  let resolveCanvas!: (c: Promise<OffscreenCanvas>) => void;
  let rejectCanvas!: (e: Error) => void;
  const canvas = new Promise<OffscreenCanvas>((resolve, reject) => {
    resolveCanvas = resolve;
    rejectCanvas = reject;
  });
  canvas.catch(() => undefined);
  jobCanvases.set(key(f), canvas);
  return warm(f, resolveCanvas).finally(() => {
    rejectCanvas(new Error('not warmed')); // a no-op once published
    jobCanvases.delete(key(f));
  });
}

async function warm(f: Footprint, publish: (c: Promise<OffscreenCanvas>) => void): Promise<void> {
  // The placeholder is asked for while /info is still on its way, with the
  // settings most files end up with (as before /info answers: nodata=0
  // except Planet). /info changes them for a few (alpha band, extra bands,
  // 16-bit stretch, palette); then this guess is dropped and the
  // placeholder asked for again. Saves /info's round trip (~0.4 s cold) on
  // every other image.
  // Not for an item whose own render settings pick bands (bidx): TiTiler's
  // STAC endpoints ignore bidx, so the guess draws every band and fails
  // (400, "Could not encode array of shape (4,…)"); /info turns it into an
  // expression.
  const guessable = !/(^|&)bidx=/.test(f.renderParams ?? '');
  const guessUrl = guessable ? previewUrl(f, 512, true, staticNodata(f)) : '';
  const guess = new AbortController();
  const early = guessable ? fetchPreview(f, guessUrl, guess.signal) : Promise.reject(new Error('no guess'));
  early.catch(() => undefined);
  const nodata = await nodataFor(f, 15_000);
  const url = previewUrl(f, 512, true, nodata);
  if (url !== guessUrl) guess.abort();
  const blob = url === guessUrl ? early : fetchPreview(f, url);
  // A white surround: ask again with nodata=255 (once), and tell the map
  // and list, which may already show this one.
  if (nodata && !isPaletteImage(f) && nodataValueOf(f) === 0 && (await whiteFrame(await blob))) {
    setNodataValue(f, 255);
    for (const cb of renderListeners) cb(f);
    return warm(f, publish);
  }
  const canvas = blob.then((b) => cleanBlob(b, url));
  publish(canvas);
  // The list card's thumbnail is this image scaled down, and the details
  // panel shows it as it is (same URL), so neither downloads it again.
  provideClean(cardThumbUrl(f), canvas, CARD_THUMB);
  provideClean(previewUrl(f, 512, true, nodata), canvas, 512);
  const c = await canvas;
  if (!hasAnyPixel(c)) flag(f, 'empty');
  rememberMask(f, c);
  done.add(key(f));
}

// ---------- broken files ----------
// Some catalogue entries can't be shown: the file has no image data (every
// pixel masked, e.g. IOM's "Port-au-Prince June 2014 part4"; OAM's own
// thumbnail of it is blank too), or it can't be read at all (RIT's 2018
// Port-au-Prince mosaic is truncated: its TIFF index points past the end).
// Found out when the preview is fetched; the UI flags them.
export type Problem = 'empty' | 'unreadable' | 'unreachable';
const problems = new Map<string, Problem>();
const problemListeners = new Set<(f: Footprint) => void>();
function flag(f: Footprint, p: Problem): void {
  if (problems.get(key(f)) === p) return;
  problems.set(key(f), p);
  for (const cb of problemListeners) cb(f);
}
/**
 * Flag a 500 from TiTiler as unreadable (or unreachable), unless it only couldn't encode the
 * result ("Could not encode array of shape (5,…)": a band layout the
 * choice above doesn't cover). The file is fine and its tiles may still draw.
 */
async function flagIfUnreadable(f: Footprint, r: Response): Promise<void> {
  const detail = await r
    .clone()
    .json()
    .then((j) => String(j?.detail ?? ''))
    .catch(() => '');
  if (/could not encode/i.test(detail)) return;
  // The file's own host refused TiTiler ("HTTP response code: 403", Tha Baw
  // Seik UAV Imagery): nothing wrong with the file that we know of.
  flag(f, /HTTP response code: 40[34]/.test(detail) ? 'unreachable' : 'unreadable');
}
export function problemOf(f: Footprint): Problem | undefined {
  return problems.get(key(f));
}
export function onProblem(cb: (f: Footprint) => void): void {
  problemListeners.add(cb);
}
function hasAnyPixel(c: OffscreenCanvas): boolean {
  const px = c.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < px.length; i += 4) if (px[i]) return true;
  return false;
}

// ---------- where each image actually has pixels ----------
// Footprints are bounding rectangles: a diagonal strip's rectangle is mostly
// empty. The placeholder fetched above (Web Mercator, exactly the bbox) shows
// where the data is, so keep a small mask of it for hit-testing and outlines.
const MASK_SIZE = 128;
interface Mask { w: number; h: number; on: Uint8Array }
const masks = new Map<string, Mask>();
const shapeListeners = new Set<(f: Footprint, g: GeoJSON.Polygon) => void>();
const masked = new Map<string, Footprint>();

function rememberMask(f: Footprint, canvas: OffscreenCanvas): void {
  const scale = Math.min(1, MASK_SIZE / Math.max(canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const on = new Uint8Array(w * h);
  for (let i = 0; i < on.length; i++) on[i] = px[i * 4 + 3] > 64 ? 1 : 0;
  masks.set(key(f), { w, h, on });
  masked.set(key(f), f);
  emitShape(key(f));
}

/** Called once per image, when both its mask and its bbox are known. */
export function onShape(cb: (f: Footprint, g: GeoJSON.Polygon) => void): void {
  shapeListeners.add(cb);
}

const emitted = new Set<string>();
function emitShape(k: string): void {
  const f = masked.get(k);
  if (!f || emitted.has(k)) return;
  const g = shapeOf(f);
  if (!g) return;
  emitted.add(k);
  for (const cb of shapeListeners) cb(f, g);
}

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const latFromMercY = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;

/** Whether f has pixels here: known once its mask is, else undefined. One cell of slack. */
export function hasPixelsAt(f: Footprint, lng: number, lat: number): boolean | undefined {
  const m = masks.get(key(f));
  const b = bboxes.get(key(f));
  if (!m || !b) return undefined;
  const [w, s, e, n] = b;
  const cx = Math.floor(((lng - w) / (e - w)) * m.w);
  const cy = Math.floor(((mercY(n) - mercY(lat)) / (mercY(n) - mercY(s))) * m.h);
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x >= 0 && y >= 0 && x < m.w && y < m.h && m.on[y * m.w + x]) return true;
    }
  return false;
}

/**
 * Ground area in m²: OAM's own area of the image's outline where STAC gives
 * one, else of the image's pixels when its mask is known (`measured`), else
 * of its bounding box.
 */
export function areaOf(f: Footprint): { m2: number; measured: boolean } | undefined {
  const fromSource = footprintAreas.get(key(f));
  if (fromSource !== undefined) return { m2: fromSource, measured: true };
  const b = bboxes.get(key(f));
  if (!b) return undefined;
  const [w, s, e, n] = b;
  const mid = ((s + n) / 2) * (Math.PI / 180);
  const boxM2 = (e - w) * 111_320 * Math.cos(mid) * (n - s) * 110_574;
  const m = masks.get(key(f));
  if (!m) return { m2: boxM2, measured: false };
  let on = 0;
  for (let i = 0; i < m.on.length; i++) on += m.on[i];
  return { m2: (boxM2 * on) / m.on.length, measured: true };
}

const shapes = new Map<string, GeoJSON.Polygon | null>();
/** Outline from the mask: each row's leftmost and rightmost pixel, down one
 * side and up the other. Exact for strips and blocks; spans the gap of a U. */
export function shapeOf(f: Footprint): GeoJSON.Polygon | undefined {
  const k = key(f);
  if (shapes.has(k)) return shapes.get(k) ?? undefined;
  const m = masks.get(k);
  const b = bboxes.get(k);
  if (!m || !b) return undefined;
  const [w, s, e, n] = b;
  const lng = (x: number) => w + (x / m.w) * (e - w);
  const lat = (y: number) => latFromMercY(mercY(n) - (y / m.h) * (mercY(n) - mercY(s)));
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  let first = -1, last = -1;
  for (let y = 0; y < m.h; y++) {
    let l = -1, r = -1;
    for (let x = 0; x < m.w; x++) if (m.on[y * m.w + x]) { if (l < 0) l = x; r = x; }
    if (l < 0) continue;
    if (first < 0) first = y;
    last = y;
    left.push([lng(l), lat(y + 0.5)]);
    right.push([lng(r + 1), lat(y + 0.5)]);
  }
  if (first < 0) { shapes.set(k, null); return undefined; }
  left.unshift([left[0][0], lat(first)]);
  right.unshift([right[0][0], lat(first)]);
  left.push([left[left.length - 1][0], lat(last + 1)]);
  right.push([right[right.length - 1][0], lat(last + 1)]);
  // Row-by-row extremes wobble by a cell; straighten each side to within
  // about a cell so slanted edges read as straight lines.
  const tol = Math.max(e - w, n - s) / Math.max(m.w, m.h);
  const ring = [...simplify(left, tol), ...simplify(right.reverse(), tol)];
  const poly: GeoJSON.Polygon = { type: 'Polygon', coordinates: [[...ring, ring[0]]] };
  shapes.set(k, poly);
  return poly;
}

function start(job: Job): void {
  running.add(job.key);
  runJob(job.f)
    .catch(() => undefined)
    .finally(() => {
      running.delete(job.key);
      pump();
    });
}

function pump(): void {
  while (running.size < CONCURRENCY && queue.length) {
    const job = queue.shift()!;
    if (done.has(job.key) || running.has(job.key)) continue;
    start(job);
  }
}

// ---------- list thumbnails ----------
// A card's thumbnail is its image's placeholder scaled down. A card that
// scrolls into view before its job has started starts it there and then
// (beyond CONCURRENCY: these are the ones on screen), rather than download
// a 144 px preview of its own and then the 512 px one as well.
// Matched by item, not URL: a card's URL changes when /info brings a
// stretch or band expression, while the job for it is under way.
function thumbnailCanvas(url: string): Promise<OffscreenCanvas> | undefined {
  const m = /\/collections\/([^/]+)\/items\/([^/]+)\/preview\.\w+\?.*\bmax_size=(\d+)/.exec(url);
  if (!m || Number(m[3]) !== CARD_THUMB) return undefined;
  const k = `${m[1]}/${m[2]}`;
  if (done.has(k)) return undefined;
  if (!running.has(k)) {
    const queued = queue.find((j) => j.key === k);
    const f = queued?.f ?? offered.get(k);
    if (!f) return undefined;
    if (queued) queue = queue.filter((j) => j !== queued);
    start({ key: k, f });
  }
  return jobCanvases.get(k);
}
setThumbnailSource(thumbnailCanvas, CARD_THUMB);

/** Warm these now (the images either side of the selected one in its
 * current view, one hovered), ahead of the rest of the queue. */
export function prefetchFirst(list: Footprint[]): void {
  const first = list.filter((f) => !done.has(key(f)) && !running.has(key(f))).map((f) => ({ key: key(f), f }));
  if (!first.length) return;
  const keys = new Set(first.map((j) => j.key));
  queue = [...first, ...queue.filter((j) => !keys.has(j.key))];
  pump();
}

/** The images in the list: each warmed (everything a click on it needs)
 * once its card comes on screen, not before. Replaces the last list. */
let offered = new Map<string, Footprint>();
export function prefetch(list: Footprint[]): void {
  offered = new Map(list.map((f) => [key(f), f]));
}

export function prefetchStats(): { done: number; running: number; queued: number } {
  return { done: done.size, running: running.size, queued: queue.length };
}

/** Douglas-Peucker on a lng/lat polyline (planar; fine at image scale). */
function simplify(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a];
    const dx = pts[b][0] - ax;
    const dy = pts[b][1] - ay;
    const len = Math.hypot(dx, dy) || 1e-12;
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / len;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}
