import { maxarTitle, titleCaseForDisplay, withoutDates } from './title';
// OpenAerialMap data access: footprint properties, TiTiler URLs, STAC items,
// and the filter model for the footprint layer.
import type { ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { PREVIEW_URL, STAC_URL, TITILER_URL, stacBbox } from '../stac';
import URLS from './footprint-urls.json';
import { sameBox, versions, type Bbox } from './captures';

/** OAM's footprint archive (global-data.pmtiles on S3), as copied into R2 by
 * the edge Worker's cron whenever OAM rebuilds it (tiles-worker src/mirror.ts):
 * read by the map (archives.ts) and the search index from there. Archive z0-13. */
export const FOOTPRINTS_PMTILES = 'https://buildings.angusmcb.com/footprints/global-data.pmtiles';
export const FOOTPRINT_MAX_ZOOM = 13;
/** Zooms 0-7 rebuilt from that archive (scripts/lowzoom_footprints.mjs),
 * thinned to keep each tile's newest images and spread the rest over the
 * map, instead of OAM's dropping of small footprints. Read in place of the archive's tiles up to
 * LOWZOOM_MAX_ZOOM (archives.ts splice). Prototype: only with ?lowzoom in
 * the page's URL, from the dev server's public/ folder. */
export const LOWZOOM_PMTILES = new URLSearchParams(globalThis.location?.search ?? '').has('lowzoom')
  ? new URL('/footprints-lowzoom.pmtiles', globalThis.location.href).href
  : null;
export const LOWZOOM_MAX_ZOOM = 7;
/** Edge tiles (tiles-worker): z/x/y tiles from PMTiles archives, cached by Cloudflare. */
export const EDGE_TILES = 'https://edge.angusmcb.com/tiles';
export const FOOTPRINT_LAYER = 'globalcoverage';
/** Full-resolution TiTiler tiles start here; below it the 512 px placeholder stands in. */
export const PREVIEW_MIN_ZOOM = 10;

/** One image of a notable group: enough for the filters, the camera and
 * the group's total area and buildings. */
export interface GroupMember {
  id: string;
  gsd: number | null;
  date: string;
  platform: string;
  bbox: [number, number, number, number] | null;
  /** m², of its own outline; null if only its bounding box is known. */
  area: number | null;
}

export interface Footprint {
  id: string;
  collection: string;
  title: string;
  provider: string;
  platform: string;
  sensor: string;
  gsd: number | null;
  license: string;
  date: string; // ISO capture date (acquisition end), '' if unknown
  /** When it was added to the catalogue; only known from the full STAC item. */
  uploaded?: string;
  thumbnail: string | null;
  cogUrl: string | null;
  assetName: string;
  renderParams: string | null;
  fileSize: number | null;
  /** The same scene under another catalogue entry (see dedupe). */
  alsoIn?: Footprint[];
  /** From the notable feed: its group (one uploader's week, or one
   * satellite event): how many images, their box and the images themselves. */
  notable?: { group: number; satellite: boolean; groupBbox?: [number, number, number, number]; members?: GroupMember[] };
}

const https = (u: unknown): string | null => (typeof u === 'string' && u ? u.replace(/^http:\/\//, 'https://') : null);

const THUMB_RULES = URLS.thumbnails.map(([re, to]) => (u: string) => u.replace(new RegExp(re!), to!));
/** A URL as the low-zoom tiles shorten it (footprint-urls.json): '~i:rest'
 * for a known prefix. Anything else is returned as it is. */
const expandPrefix = (u: string) => {
  const m = /^~(\d+):/.exec(u);
  const prefix = m && URLS.prefixes[Number(m[1])];
  return prefix ? prefix + u.slice(m[0].length) : u;
};
/** The COG and thumbnail URLs of a footprint, from OAM's tiles (as they
 * are) or the low-zoom tiles (shortened; a thumbnail '=j' is made from the
 * COG URL by rule j). */
export function expandUrls(uuid: unknown, thumbnail: unknown): { cog: unknown; thumbnail: unknown } {
  const cog = typeof uuid === 'string' ? expandPrefix(uuid) : uuid;
  if (typeof thumbnail !== 'string') return { cog, thumbnail };
  const rule = /^=(\d+)$/.exec(thumbnail);
  const made = rule && typeof cog === 'string' ? THUMB_RULES[Number(rule[1])]?.(cog) : undefined;
  return { cog, thumbnail: made ?? expandPrefix(thumbnail) };
}

/** From a feature of OAM's global-data.pmtiles. */
export function fromTileProps(p: Record<string, unknown>): Footprint {
  const urls = expandUrls(p.uuid, p.thumbnail);
  return {
    id: String(p._id),
    collection: String(p.collection ?? 'openaerialmap'),
    title: String(p.title ?? 'Untitled image'),
    provider: String(p.provider ?? 'Unknown provider'),
    platform: String(p.platform ?? 'unknown').toLowerCase(),
    sensor: String(p.sensor ?? ''),
    gsd: typeof p.gsd === 'number' ? gsdMetres(p.gsd) : null,
    license: String(p.license ?? ''),
    date: String(p.acquisition_end ?? ''),
    thumbnail: https(urls.thumbnail),
    cogUrl: https(urls.cog),
    assetName: String(p.asset_name ?? 'visual'),
    renderParams: p.render_params ? String(p.render_params) : null,
    fileSize: typeof p.file_size === 'number' ? p.file_size : null,
  };
}

export interface StacInfo {
  bbox: [number, number, number, number];
  footprint: Footprint;
  /** The image's own outline, where the source publishes one (Vantor,
   * Planet, OAM "oam:footprint_source": "mask"); null for a bounding box. */
  outline: GeoJSON.Polygon | GeoJSON.MultiPolygon | null;
}

/** From a STAC item; used for exact bounds and to restore a selection from the URL. */
export async function fetchStac(collection: string, id: string, signal?: AbortSignal): Promise<StacInfo> {
  const res = await fetch(`${STAC_URL}/collections/${encodeURIComponent(collection)}/items/${encodeURIComponent(id)}`, { signal });
  if (!res.ok) throw new Error(`STAC ${collection}/${id}: HTTP ${res.status}`);
  const f = await res.json();
  const p = f.properties ?? {};
  const g = f.geometry;
  const real = (f.collection ?? collection) !== 'openaerialmap' || p['oam:footprint_source'] === 'mask';
  return {
    bbox: stacBbox(f.bbox),
    outline: real && (g?.type === 'Polygon' || g?.type === 'MultiPolygon') ? g : null,
    footprint: fromStacItem(f, collection),
  };
}

/** Several images of one collection, from one STAC search (a notable
 * group's, to select them together), in no particular order. */
export async function fetchFootprints(collection: string, ids: string[], signal?: AbortSignal): Promise<{ footprint: Footprint; bbox: [number, number, number, number] }[]> {
  if (!ids.length) return [];
  const res = await fetch(`${STAC_URL}/search?collections=${encodeURIComponent(collection)}&ids=${ids.map(encodeURIComponent).join(',')}&limit=${ids.length}`, { signal });
  if (!res.ok) throw new Error(`STAC ${collection}: HTTP ${res.status}`);
  return ((await res.json()).features ?? [])
    .filter((f: any) => f?.id && Array.isArray(f.bbox) && f.bbox.length === 4 && f.assets?.visual?.href)
    .map((f: any) => ({ footprint: fromStacItem(f, collection), bbox: stacBbox(f.bbox) }));
}

/** A STAC item as a footprint, with the fields the footprint tiles carry. */
export function fromStacItem(f: any, collection = 'openaerialmap'): Footprint {
  const p = f.properties ?? {};
  return {
    id: f.id,
    collection: f.collection ?? collection,
    title: p.title ?? f.id,
    provider: p['oam:producer_name'] ?? p.providers?.[0]?.name ?? 'Unknown provider',
    platform: String(p['oam:platform_type'] ?? p.platform ?? 'unknown').toLowerCase(),
    // Planet's items say `sensor` (as the tiles do); Vantor's have none, and
    // their title names the satellite.
    sensor: p.sensor ?? ((p.instruments ?? []).join(', ') || (/Vantor\s+(\S+)\s+Image/i.exec(p.title ?? '')?.[1] ?? '')),
    gsd: gsdMetres(p.gsd ?? null),
    license: p.license ?? '',
    date: p.end_datetime ?? p.datetime ?? p.start_datetime ?? '',
    // '' once the item is known to have none; undefined means not fetched yet.
    uploaded: p.created ?? p.ingestion_datetime ?? '',
    thumbnail: https(f.assets?.thumbnail?.href),
    cogUrl: https(f.assets?.visual?.href),
    assetName: 'visual',
    renderParams: null,
    fileSize: f.assets?.visual?.['file:size'] ?? null,
    ...(p.notable && {
      notable: {
        group: Number(p.notable.group?.size) || 1,
        satellite: String(p.notable.group?.key ?? '').startsWith(f.collection) && f.collection !== 'openaerialmap',
        groupBbox: Array.isArray(p.notable.group?.bbox) && p.notable.group.bbox.length === 4 && p.notable.group.bbox.every(Number.isFinite)
          ? stacBbox(p.notable.group.bbox) : undefined,
        members: Array.isArray(p.notable.group?.members)
          ? p.notable.group.members.filter((m: any) => Array.isArray(m) && m.length >= 5).map((m: any): GroupMember => ({
            id: String(m[0]),
            gsd: typeof m[1] === 'number' ? m[1] : null,
            date: String(m[2] ?? ''),
            platform: String(m[3] ?? ''),
            bbox: Array.isArray(m[4]) && m[4].length === 4 && m[4].every(Number.isFinite) ? stacBbox(m[4]) : null,
            area: typeof m[5] === 'number' && m[5] > 0 ? m[5] : null,
          }))
          : undefined,
      },
    }),
  };
}

// The list on the spinning globe: the last ~3 months scored by the edge
// worker (tiles-worker src/notable.ts), humanitarian imagery and disasters
// weighted up, one image per upload burst or satellite event, best first,
// with hand-picked older scenes mixed in. Only the worker makes it: when it
// can't be had, the globe lists the images in view instead.
const NOTABLE_URL = 'https://edge.angusmcb.com/feeds/oam-notable.json';

export interface Newest { footprint: Footprint; bbox: [number, number, number, number] }

/** The notable list. */
export async function fetchNewest(): Promise<Newest[]> {
  // The feed can take several seconds when the worker's copy in that
  // location has to be made (a year of imagery); the images in view stand
  // in meanwhile.
  const get = async () => {
    const res = await fetch(NOTABLE_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`notable: HTTP ${res.status}`);
    return res.json();
  };
  // Once more after a pause: the first request after the computer wakes can
  // fail before the network is back.
  const d = await get().catch(() => new Promise((r) => setTimeout(r, 2000)).then(get));
  const list = (d.features ?? []).filter((f: any) => f.id && Array.isArray(f.bbox) && f.bbox.length === 4 && f.assets?.visual?.href)
    .map((f: any) => ({ footprint: fromStacItem(f), bbox: stacBbox(f.bbox) }));
  for (const f of d.features ?? []) {
    const collection = f.collection ?? 'openaerialmap';
    const notable = f.properties?.notable;
    const t = notable?.title;
    if (f.id && typeof t === 'string' && t.trim()) feedTitles.set(`${collection}/${f.id}`, t.trim());
    // Building counts, where the worker knew them (tiles-worker src/counts.ts):
    // the card's, then each group member's 7th element.
    const count = (id: unknown, n: unknown) => {
      if (typeof id === 'string' && (n === null || (typeof n === 'number' && n >= 0))) feedBuildings.set(`${collection}/${id}`, n);
    };
    if (notable && 'buildings' in notable) count(f.id, notable.buildings);
    for (const m of notable?.group?.members ?? []) if (Array.isArray(m) && m.length > 6) count(m[0], m[6]);
  }
  return list;
}

/** Detected buildings by image (collection/id), as the notable feed gave
 * them: a count (0: processed, none) or null (not processed yet). Read by
 * buildings.ts in place of a request per image. */
export const feedBuildings = new Map<string, number | null>();

// Titles the notable feed gives its hand-picked scenes (tiles-worker
// src/curated.ts), in place of uploads' own, such as "KBY" or "Maxar
// 10300100BBC8B100". Kept by image, not on the footprint, so the card, the
// details and search all show it whichever copy of the image they hold. The
// upload's own title stays the footprint's, for search and the tooltip.
const feedTitles = new Map<string, string>();
/** A title given to an image elsewhere (tiled.ts's names), as the feed's are. */
export function giveTitle(collection: string, id: string, title: string): void {
  feedTitles.set(`${collection}/${id}`, title);
}

// Contrast stretch for files that aren't 8-bit (some DigitalGlobe uploads
// are 16-bit, values up to 4095): TiTiler renders them almost black without
// one. One min,max per band, filled in by items.ts from TiTiler's band
// statistics.
const rescales = new Map<string, string[]>();
export function setRescale(f: Footprint, rescale: string[]): void {
  rescales.set(`${f.collection}/${f.id}`, rescale);
}

// Which bands to draw, for files with more than red, green, blue (and
// alpha): satellite and survey images often add near-infrared, which TiTiler
// would pack into a 4-channel JPEG (read by browsers as CMYK) or fail to
// encode as WebP/PNG. A TiTiler expression such as "b1;b2;b3" (items.ts).
const bandExpressions = new Map<string, string>();
export function setBands(f: Footprint, expression: string): void {
  bandExpressions.set(`${f.collection}/${f.id}`, expression);
}

/**
 * The value that marks an image's empty surround, when it isn't 0: 255 for
 * a white collar, a colour-table index for palette images (whose index 0
 * can be a real colour), or null when nothing should be treated as empty.
 */
const nodataValues = new Map<string, number | null>();
export function setNodataValue(f: Footprint, v: number | null): void {
  nodataValues.set(`${f.collection}/${f.id}`, v);
}
export function nodataValueOf(f: Footprint): number | null {
  const v = nodataValues.get(`${f.collection}/${f.id}`);
  return v === undefined ? 0 : v;
}
export const isPaletteImage = (f: Footprint) => paletteImages.has(`${f.collection}/${f.id}`);
/** Palette images (see palette.ts): fetched as lossless PNG. */
const paletteImages = new Set<string>();
export function setPaletteImage(f: Footprint): void {
  paletteImages.add(`${f.collection}/${f.id}`);
}
const lossless = (f: Footprint) => paletteImages.has(`${f.collection}/${f.id}`);

/** Render parameters: the item's own if it has them, else band choice, optional nodata=0 and stretch (see items.ts). */
function renderQuery(f: Footprint, nodata: boolean): string {
  const k = `${f.collection}/${f.id}`;
  const bands = bandExpressions.get(k);
  if (f.renderParams) {
    if (!bands) return `&${f.renderParams}`;
    const own = new URLSearchParams(f.renderParams);
    own.delete('bidx'); // replaced by the expression
    const stretch = own.has('rescale') ? [] : (rescales.get(k) ?? []);
    return `&expression=${encodeURIComponent(bands)}&${own}` + stretch.map((r) => `&rescale=${r}`).join('');
  }
  const v = nodataValueOf(f);
  return (
    (bands ? `&expression=${encodeURIComponent(bands)}` : '') +
    (nodata && v !== null ? `&nodata=${v}` : '') +
    (rescales.get(k) ?? []).map((r) => `&rescale=${r}`).join('')
  );
}

/** The render settings the map's tiles ask TiTiler for, for the details
 * dialog: band expression, stretch, nodata, or the item's own. */
export function renderSettings(f: Footprint, nodata: boolean): string {
  return decodeURIComponent(renderQuery(f, nodata).replace(/^&/, '')).replace(/&/g, ' · ');
}

/**
 * Pixel size in metres. Some files in EPSG:4326 report it in degrees
 * (5.6e-6 for a 0.62 m image), which would read as "0 cm".
 */
export function gsdMetres(gsd: number | null): number | null {
  if (gsd == null || !(gsd > 0)) return null;
  return gsd < 1e-4 ? gsd * 111_320 : gsd;
}

/** TiTiler XYZ template. */
export function tileUrl(f: Footprint, nodata = true): string {
  return `${TITILER_URL}/collections/${f.collection}/items/${f.id}/tiles/WebMercatorQuad/{z}/{x}/{y}${lossless(f) ? '.png' : ''}?assets=${f.assetName}${renderQuery(f, nodata)}`;
}

/**
 * A small whole-image render from TiTiler, used instead of OAM's thumbnail
 * PNGs: those are ~400 KB each (about 730 px wide) and come without CORS
 * headers unless asked, which breaks MapLibre once an <img> has cached them.
 * This is a few KB, cached by CloudFront, and always CORS-enabled. With
 * `mercator` it is warped to Web Mercator, so it fits the lon/lat bbox exactly
 * when placed on the map.
 */
export function previewUrl(f: Footprint, maxSize: number, mercator = false, nodata = true): string {
  const crs = mercator ? '&dst_crs=EPSG:3857' : '';
  return `${PREVIEW_URL}/collections/${f.collection}/items/${f.id}/preview.${lossless(f) ? 'png' : 'webp'}?assets=${f.assetName}${renderQuery(f, nodata)}&max_size=${maxSize}${crs}`;
}

/** Zoom at which one screen pixel is about one image pixel. */
export function nativeZoom(gsd: number | null, lat: number): number {
  if (!gsd) return 20;
  return Math.min(22, Math.ceil(Math.log2((2 * 20037508.34 * Math.cos((lat * Math.PI) / 180)) / (256 * gsd))));
}

// ---------- duplicates ----------

/**
 * Vantor catalog ID: 16 upper-case hex characters, e.g. 10400100B90B7700
 * (WorldView) or B1100011009D1610 (Legion). Only looked for in titles of
 * images credited to Vantor/Maxar/DigitalGlobe, to keep false matches out.
 */
/**
 * Vantor titles read like "Nepal-Flooding-Aug-2026 - [POST] Vantor WV03 Image
 * B0400011009ECD10" (sometimes with no event). Split into a short title,
 * "Vantor WV03 · 9 Sep 2026", and the event, "Nepal Flooding Aug 2026, after".
 */
const VANTOR_TITLE = /^\s*(.*?)\s*-\s*(?:\[(PRE|POST)\]\s*)?Vantor\s+(\S+)\s+Image\s+\S+\s*$/i;
export function displayTitle(f: Footprint): string {
  const given = feedTitles.get(`${f.collection}/${f.id}`);
  if (given) return given;
  const maxar = f.collection === 'openaerialmap' && /^maxar\b/i.test(f.provider.trim())
    ? maxarTitle(f.title.trim(), f.sensor) : undefined;
  const title = maxar ?? withoutDates(sourceTitle(f));
  return titleCaseForDisplay(title);
}

function sourceTitle(f: Footprint): string {
  if (f.collection === 'vantor-opendata') {
    const m = VANTOR_TITLE.exec(f.title);
    if (!m) return f.title;
    const event = (m[1] || vantorEventSlug(f.cogUrl)).replace(/-/g, ' ');
    const when = m[2] ? (m[2].toUpperCase() === 'PRE' ? ' (pre-event)' : ' (post-event)') : '';
    return event ? event + when : `Vantor ${m[3]}`;
  }
  if (f.collection === 'planet-opendata') {
    const t = f.title
      // " - 20260728_112841_81_251e": a Planet scene ID, which can differ
      // from the item ID ("..._ssc12_u000" vs "..._ssc12_u0001")
      .replace(/\s+-\s+\d{8}_\d{6}\w*$/, '')
      .replace(/\s+—\s+\d{4}-\d\d-\d\d \d\d:\d\d UTC$/, ''); // " — 2026-06-26 12:35 UTC"
    const phase = /\/(pre|post)-event\//.exec(f.cogUrl ?? '')?.[1];
    return phase && !/\b(pre|post)-event\b/i.test(t) ? `${t} (${phase}-event)` : t;
  }
  const task = /^Task of (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)$/i.exec(f.title);
  if (task && Number.isFinite(Date.parse(task[1]))) {
    return 'Survey';
  }
  // Keep survey identifiers and tile numbers. Strip
  // known export suffixes only when a useful name remains.
  const title = f.title.replace(/\.(?:tiff?|jpe?g|jp2|png)$/i, '')
    .replace(/[_ -]+(?:transparent[_ -]+)?(?:ortho)?mosaic(?:[_ -]+group[_ -]*\d+(?:[_ -]+\d+)?)?$/i, '')
    .replace(/_+/g, ' ').trim();
  return title || f.title;
}
/** What search matches of a Vantor file path: everything after "/events/",
 * so "ebola" finds DRC images whose titles don't name the event. */
function eventPathTail(url: unknown): string {
  const i = typeof url === 'string' ? url.indexOf('/events/') : -1;
  return i < 0 ? '' : (url as string).slice(i + 8);
}
/** The event folder in a Vantor file path, '' if none. */
export function vantorEventSlug(url: unknown): string {
  return typeof url === 'string' ? (/\/events\/([^/]+)\//.exec(url)?.[1] ?? '') : '';
}
/** The line under a title in the list and search: capture date and where
 * it came from (the provider, or for Vantor the satellite). */
export function displaySub(f: Footprint): string {
  const m = f.collection === 'vantor-opendata' ? VANTOR_TITLE.exec(f.title) : null;
  const who = m ? `Vantor ${m[3]}` : providerLabel(f) || sourceLabel(f.collection);
  return [fmtDate(f.date), who].filter(Boolean).join(' · ');
}
/** The provider, unless the source name already says it ("Vantor" in "Vantor Open Data"). */
export function providerLabel(f: Footprint): string {
  const p = f.provider.trim().replace(/^Planet Labs,? PBC$/i, 'Planet Labs');
  if (!p || /^unknown provider$/i.test(p)) return '';
  return sourceLabel(f.collection).toLowerCase().includes(p.toLowerCase()) ? '' : p;
}

/**
 * The one ID a scene has wherever it is listed: a Vantor catalog ID, or a
 * Planet scene ID ("planet:20261207_074516_42_2544"). Planet uploads some
 * disaster scenes to OpenAerialMap too, with the scene ID in the title
 * ("20261218_075217_89_300b", "[Post] 20260826_050125_99_255f") or the file
 * name (`cog-<scene ID>_visual.tif`).
 */
export function sceneKey(f: Footprint): string | null {
  const planet = planetSceneId(f);
  return planet ? `planet:${planet}` : catalogId(f);
}

// PlanetScope and Pelican "20261207_074516_42_2544", SkySat "20261118_040833_ssc12_u0001".
const PLANET_SCENE = /(?<![0-9A-Za-z])(\d{8}_\d{6}_(?:\d{2}_[0-9a-f]{4}|ssc\d+[a-z]?\d*_u\d{4}))(?![0-9A-Za-z])/;
function planetSceneId(f: Footprint): string | null {
  if (f.collection === 'planet-opendata') return f.id;
  if (!/\bplanet\b/i.test(f.provider)) return null;
  return (PLANET_SCENE.exec(f.title) ?? PLANET_SCENE.exec(f.cogUrl?.split('/').pop() ?? ''))?.[1] ?? null;
}

export function catalogId(f: Footprint): string | null {
  if (f.collection === 'vantor-opendata') return f.id.toUpperCase();
  if (!/vantor|maxar|digital ?globe/i.test(`${f.provider} ${f.title}`)) return null;
  const m = /\b([0-9A-F]{16})\b/.exec(f.title);
  return m && /\d/.test(m[1]) ? m[1] : null;
}

/**
 * Vantor and Planet scenes in their own collections have often also been
 * uploaded to OpenAerialMap as separate files ("Vantor 10400100B90B7700",
 * "20261207_074516_42_2544"). Keep one entry per scene (see sceneKey),
 * preferring the original for its metadata (event title, off-nadir, cloud
 * cover, pre/post phase); the others hang off it as `alsoIn`, since their
 * files can be much smaller downloads.
 */
const ORIGINALS = new Set(['vantor-opendata', 'planet-opendata']);
export function dedupe(list: Footprint[], extent?: (f: Footprint) => Bbox | undefined): { kept: Footprint[]; hidden: Footprint[] } {
  const scenes = dedupeScenes(list);
  return extent ? dedupeUploads(scenes, extent) : scenes;
}

/**
 * An OAM image uploaded twice: the same outline (above 0.97 overlap) and
 * the same capture date or the same file (to the byte); or the same title
 * but for a version suffix ("U_047_V1", "U_047_V1.1"), whose outlines can
 * differ a little more (see captures.ts versions). Around Kakuma six flights went up twice, two
 * of them with the upload date as their capture date; in Zanzibar's 2016-2018
 * mapping, 136 of 347 squares are there two or three times. One entry each,
 * the earliest capture date first; the others hang off it as `alsoIn`.
 * Not merely the same outline and resolution: a site flown again on the
 * same flight plan has those too.
 */
function dedupeUploads(d: { kept: Footprint[]; hidden: Footprint[] }, extent: (f: Footprint) => Bbox | undefined): { kept: Footprint[]; hidden: Footprint[] } {
  const copies = (a: Footprint, b: Footprint, ba: Bbox, bb: Bbox) =>
    versions(a, b, ba, bb) ||
    (sameBox(ba, bb) && (a.date.slice(0, 10) === b.date.slice(0, 10) || (!!a.fileSize && a.fileSize === b.fileSize)));
  const oam = d.kept.filter((f) => f.collection === 'openaerialmap' && !f.alsoIn && extent(f));
  const box = new Map(oam.map((f) => [f, extent(f)!]));
  oam.sort((a, b) => box.get(a)![0] - box.get(b)![0]);
  const copyOf = new Map<Footprint, Footprint>();
  for (let x = 0; x < oam.length; x++) {
    const a = oam[x], ba = box.get(a)!;
    for (let y = x + 1; y < oam.length; y++) {
      const b = oam[y], bb = box.get(b)!;
      if (bb[0] > ba[2]) break;
      if (copyOf.has(a) || copyOf.has(b) || !copies(a, b, ba, bb)) continue;
      // The earlier capture date stands: a re-upload often carries its upload date.
      const [keep, drop] = (b.date && b.date < a.date) || !a.date ? [b, a] : [a, b];
      copyOf.set(drop, keep);
    }
  }
  if (!copyOf.size) return d;
  const extra = new Map<Footprint, Footprint[]>();
  for (const [drop, keep] of copyOf) {
    let k = keep;
    while (copyOf.has(k)) k = copyOf.get(k)!;
    extra.set(k, [...(extra.get(k) ?? []), drop]);
  }
  const kept = d.kept.filter((f) => !copyOf.has(f)).map((f) => (extra.has(f) ? { ...f, alsoIn: extra.get(f) } : f));
  return { kept, hidden: [...d.hidden, ...copyOf.keys()] };
}

function dedupeScenes(list: Footprint[]): { kept: Footprint[]; hidden: Footprint[] } {
  const groups = new Map<string, Footprint[]>();
  for (const f of list) {
    const id = sceneKey(f);
    if (id) groups.set(id, [...(groups.get(id) ?? []), f]);
  }
  // In the list's order: a group where its first image was (the notable
  // list's order is its ranking).
  const kept: Footprint[] = [];
  const hidden: Footprint[] = [];
  for (const f of list) {
    const id = sceneKey(f);
    const group = id ? groups.get(id)! : null;
    if (!group) {
      kept.push(f);
      continue;
    }
    if (group[0] !== f) continue;
    // Only a Vantor or Planet original stands in for the others: it is the
    // whole scene. OAM uploads sharing a catalog ID without one are often
    // tiles of that scene (up to 17 files around Anguilla), so they all stay.
    const original = group.find((g) => ORIGINALS.has(g.collection));
    if (!original) {
      // Every Planet scene on OAM (26 in December 2026) is in Planet's own
      // collection too. The copy's footprint is a rectangle, the original's
      // its real outline, so the copy is often in view when the original
      // isn't: leave it out then too, or it shows alone, titled with its ID.
      if (id!.startsWith('planet:')) hidden.push(...group);
      else kept.push(...group);
      continue;
    }
    const rest = group.filter((g) => g !== original);
    kept.push(rest.length ? { ...original, alsoIn: rest } : original);
    hidden.push(...rest);
  }
  return { kept, hidden };
}

// ---------- filters ----------

export interface Filters {
  source: string; // collection id or ''
  platform: string; // uav | aircraft | satellite | ''
  date: string; // capture date within: 30d | 12m | 5y | '' (all)
  resolution: string; // high | low | '' (any)
}

/**
 * High resolution is the default: coarse imagery (Planet, Landsat-class
 * scenes) has enormous footprints that cover the world view, and it isn't
 * what people come here for.
 */
export const HIGH_RES_MAX_GSD = 1.5;
export const DEFAULT_FILTERS: Filters = { source: '', platform: '', date: '', resolution: 'high' };

export const SOURCES: Array<[string, string]> = [
  ['openaerialmap', 'OpenAerialMap'],
  ['vantor-opendata', 'Vantor Open Data'],
  ['planet-opendata', 'Planet Open Data'],
];
export const PLATFORMS: Array<[string, string]> = [
  ['uav', 'Drone'],
  ['aircraft', 'Aircraft'],
  ['satellite', 'Satellite'],
];
export const RESOLUTIONS: Array<[string, string]> = [
  // No number in the labels: the cut-off may move.
  ['high', 'High resolution'],
  ['low', 'Low resolution'],
];
export const DATES: Array<[string, string]> = [
  ['30d', 'Last 30 days'],
  ['12m', 'Last 12 months'],
  ['5y', 'Last 5 years'],
];
const DATE_DAYS: Record<string, number> = { '30d': 30, '12m': 365, '5y': 5 * 365 + 1 };

/** Filters changed from the defaults. */
export function activeFilterCount(f: Filters): number {
  return (Object.keys(f) as Array<keyof Filters>).filter((k) => f[k] !== DEFAULT_FILTERS[k]).length;
}

const isoDaysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString();

/**
 * Search matches the start of words: "goma" finds "Goma 2024" but not
 * "Mangomarca". A word starts after any of these characters (or at the
 * start), so "nepal flooding" finds "Nepal-Flooding-Aug-2026".
 */
// Fold Latin accents without dropping meaningful vowels in other scripts.
export function fold(s: string): string {
  return s.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC').replace(/ß/g, 'ss').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/ς/g, 'σ');
}
export function searchWords(q: string): string[] {
  return fold(q).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
}
export function searchHaystack(p: Record<string, unknown>): string {
  const label = /^maxar\b/i.test(String(p.provider ?? '').trim()) ? displayTitle(fromTileProps(p)) : '';
  return ' ' + searchWords(`${label} ${p.title ?? ''} ${p.provider ?? ''} ${p._id ?? ''} ${eventPathTail(p.uuid)}`).join(' ');
}
export function haystackHas(haystack: string, word: string): boolean {
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(word)
    ? haystack.includes(word) : haystack.includes(` ${word}`);
}

/** The same filters as footprintFilter, for footprint properties in JS. */
export function matchesFilters(p: Record<string, unknown>, f: Filters): boolean {
  if (f.source && p.collection !== f.source) return false;
  if (f.platform && String(p.platform ?? '').toLowerCase() !== f.platform) return false;
  const days = DATE_DAYS[f.date];
  if (days && !(String(p.acquisition_end ?? '') >= isoDaysAgo(days))) return false;
  const gsd = gsdMetres(typeof p.gsd === 'number' ? p.gsd : null);
  if (f.resolution === 'high' && !(gsd != null && gsd <= HIGH_RES_MAX_GSD)) return false;
  if (f.resolution === 'low' && !(gsd != null && gsd > HIGH_RES_MAX_GSD)) return false;
  return true;
}

/** MapLibre filter for footprint features. */
export function footprintFilter(f: Filters): FilterSpecification {
  const all: ExpressionSpecification[] = [];
  const date = ['coalesce', ['get', 'acquisition_end'], ''] as ExpressionSpecification;
  // Same degrees-to-metres correction as gsdMetres().
  const raw = ['coalesce', ['get', 'gsd'], -1] as ExpressionSpecification;
  const gsd = ['case', ['all', ['>', raw, 0], ['<', raw, 1e-4]], ['*', raw, 111320], raw] as ExpressionSpecification;
  if (f.source) all.push(['==', ['get', 'collection'], f.source]);
  if (f.platform) all.push(['==', ['downcase', ['coalesce', ['get', 'platform'], '']], f.platform]);
  const days = DATE_DAYS[f.date];
  if (days) all.push(['>=', date, isoDaysAgo(days)]);
  // Images without a gsd count as neither: they show only under "Any".
  if (f.resolution === 'high') all.push(['>', gsd, 0], ['<=', gsd, HIGH_RES_MAX_GSD]);
  if (f.resolution === 'low') all.push(['>', gsd, HIGH_RES_MAX_GSD]);
  return ['all', ...all] as FilterSpecification;
}

// ---------- formatting ----------

const decimal = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const integer = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export function fmtDate(iso: string): string {
  if (!iso) return 'Unknown date';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function fmtGsd(gsd: number | null): string {
  if (gsd == null) return '? m';
  return gsd < 1 ? `${integer.format(gsd * 100)} cm` : `${decimal.format(gsd)} m`;
}

export function fmtArea(m2: number | undefined): string {
  if (m2 == null) return '';
  // To the nearest hectare below a square kilometre, else the nearest km².
  if (m2 < 1e6) return `${Math.round(m2 / 1e4).toLocaleString()} ha`.replace(/^0 ha$/, '< 1 ha');
  return `${Math.round(m2 / 1e6).toLocaleString()} km²`;
}

export function fmtBytes(n: number | null): string {
  if (n == null) return '–';
  if (n < 1024 ** 2) return `${integer.format(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${integer.format(n / 1024 ** 2)} MB`;
  return `${decimal.format(n / 1024 ** 3)} GB`;
}

export const platformLabel = (p: string) => ({ uav: 'Drone', aircraft: 'Aircraft', satellite: 'Satellite' })[p] ?? p;
export const sourceLabel = (c: string) => SOURCES.find(([id]) => id === c)?.[1] ?? c;
