import { imageNavigation } from './navigation';
import { groupCaptures, isSurvey, surveyName } from './captures';
import CountryWorker from './country.worker?worker';
import { geometryBbox, placesImage, union } from './extents';
import { nearbyZoom } from './nearby';
import { globeZoomForSize } from './zoom';
import 'maplibre-gl/dist/maplibre-gl.css';
import { observeCleanImages, setClip } from './edges';
import './app.css';
import { GPUInitializationError, type MapGeoJSONFeature, type MapSourceDataEvent } from 'maplibre-gl';
import { createMapView, fitTo } from './mapview';
import { addTerrain } from './terrain';
import {
  DEFAULT_FILTERS,
  FOOTPRINT_MAX_ZOOM,
  PLATFORMS,
  RESOLUTIONS,
  SOURCES,
  activeFilterCount,
  DATES,
  dedupe,
  fetchStac,
  fetchFootprints,
  fetchNewest,
  displaySub,
  displayTitle,
  fmtArea,
  fmtGsd,
  fromTileProps,
  platformLabel,
  type Filters,
  type Footprint,
  type GroupMember,
  matchesFilters,
  nativeZoom,
  giveTitle,
} from './oam';
import { captureMosaic } from './mosaic';
import { excludedIds, isExcluded, tiledOf, tiledReady } from './tiled';
import * as items from './items';
import { createSearch } from './search';
import { createSheet } from './sheet';
import { loadCatalogue } from './catalogue';
import { buildingsArchive, buildingsFor, prepareBuildings, type Buildings } from './buildings';
import { detailsOpen, openDetails, type DetailsExtras } from './details';

// Cards load their image only when scrolled into view, so a long list is
// cheap; the next page is added as the end of the list comes into view.
const PAGE = 100;
const SHORT_LIST = 5;

interface State {
  filters: Filters;
  zoom: number;
  visible: Footprint[]; // footprints in view, after filters
  /** The list's rows: `visible`, with each capture's scenes as one entry. */
  entries: Entry[];
  hidden: number; // footprints in view the filters hide
  /** In the order picked: the last is the active one. */
  selection: Map<string, Selected>;
  limit: number;
  showBuildings: boolean;
}

type Bbox = [number, number, number, number];
/** One row of the list: an image, or the scenes of one satellite capture
 * (captures.ts), which are picked, stepped through and counted together. */
interface Entry {
  id: string; // the image's, or `capture:` and its first scene's
  members: Footprint[]; // in time order
}
interface Selected {
  f: Footprint;
  bbox: Bbox | null;
  nodata: boolean;
  buildings: Buildings | null; // detected buildings over it
  shown: boolean; // its tiles are on the map
  abort: AbortController;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
// Phones: the sidebar as a bottom sheet over the map (sheet.ts).
const sheet = createSheet($('.layout'), $('#sidebar'), $('#content'));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- URL state ----------
const params = new URLSearchParams(location.hash.slice(1));

/**
 * A link to images opens on them, not on the globe: their STAC items are
 * asked for at once (before the map is made), and the map stays out of
 * sight until it has jumped there (see openOnLink).
 */
const linkedItems = params.has('lat') ? [] : params.getAll('item').filter((item) => item.includes('/'));
const linkedStac = new Map(linkedItems.map((item) => {
  const [collection, id] = item.split('/');
  const info = fetchStac(collection, id);
  info.catch(() => undefined); // reported where it is awaited
  return [item, info] as const;
}));
let openingLink = linkedItems.length > 0;
if (openingLink) document.getElementById('map')?.classList.add('opening-link');
/** The map in sight: after the jump to the linked images, or without it. */
function openOnLink(): void {
  if (!openingLink) return;
  openingLink = false;
  $('#map').classList.remove('opening-link');
}
// Not for ever, if STAC is slow: then it flies there as usual.
if (openingLink) setTimeout(openOnLink, 4000);

function globeZoom(): number {
  const el = document.getElementById('map');
  const size = el ? Math.min(el.clientWidth, el.clientHeight) : 600;
  // Phones keep a margin round it; desktops have the room for a big globe.
  return globeZoomForSize(size, PHONE ? 0.75 : 1.1);
}
// Phones have no filters (too much for the room): the defaults, whatever
// the link says.
const PHONE = matchMedia('(max-width: 720px), (max-height: 500px)').matches;
function readFilters(p: URLSearchParams): State['filters'] {
  if (PHONE) p = new URLSearchParams();
  return {
    source: p.get('source') ?? '',
    platform: p.get('platform') ?? '',
    date: p.get('date') ?? '',
    // Absent means the default (high); "any" is stored as ''.
    resolution: { high: 'high', low: 'low', any: '' }[p.get('res') ?? 'high'] ?? 'high',
  };
}
const state: State = {
  filters: readFilters(params),
  // Links carry the selected image, not a map position: a shared link zooms
  // to the image; with none, start on the whole globe (see spin below).
  // Older links with lat/lon/z still open where they point.
  zoom: params.has('z') ? Number(params.get('z')) : globeZoom(),
  visible: [],
  entries: [],
  hidden: 0,
  selection: new Map(),
  limit: PAGE,
  showBuildings: true,
};

/**
 * The link holds the selected images and the filters, not the map position.
 * Selecting a different image adds a history entry, so Back returns to the
 * previous one; adding or removing one with shift, and filter changes,
 * replace the current entry.
 */
function writeUrl(mode: 'push' | 'replace' = 'replace'): void {
  const p = new URLSearchParams();
  // A listed tiled capture by its first selected tile: the link opens it whole.
  const linked = new Set<string>();
  for (const { f } of state.selection.values()) {
    const t = tiledOf(f);
    if (t && linked.has(t.id)) continue;
    if (t) linked.add(t.id);
    p.append('item', `${f.collection}/${f.id}`);
  }
  const f = state.filters;
  if (f.source) p.set('source', f.source);
  if (f.platform) p.set('platform', f.platform);
  if (f.date) p.set('date', f.date);
  if (f.resolution !== DEFAULT_FILTERS.resolution) p.set('res', f.resolution || 'any');
  const hash = p.toString() ? `#${p}` : location.pathname + location.search;
  if ((p.toString() ? `#${p}` : '') === location.hash) return;
  if (mode === 'push') history.pushState(null, '', hash);
  else history.replaceState(null, '', hash);
}

// ---------- map ----------
function startMap() {
  try {
    return createMapView('map', {
      // Default centre on Somalia, so the globe shows Africa and Asia together.
      center: [Number(params.get('lon') ?? 46), Number(params.get('lat') ?? 5)],
      zoom: state.zoom,
    });
  } catch (error) {
    if (error instanceof GPUInitializationError) {
      const message = document.querySelector<HTMLTemplateElement>('#webgl-error')!;
      document.body.replaceChildren(message.content);
    }
    throw error;
  }
}
const view = startMap();
const map = view.map;
// Older captures cut into tiles: one image each, with its own name and
// outline (tiled.ts). The list regroups once they are known.
void tiledReady.then(async (list) => {
  for (const c of list) for (const id of c.members) giveTitle('openaerialmap', id, c.name);
  await view.ready;
  view.setTiled(list, excludedIds());
  if (list.length) scheduleRefresh();
});
void view.ready.then(() => addTerrain(map, $<HTMLButtonElement>('#terrain-toggle')));

/** Each footprint's extent so far, from the pieces of it the tiles hold
 * (until its STAC bbox is in): enough to tell whether two Vantor strips, or
 * two OAM tiles, touch. Only from tiles fine enough to tell (extents.ts):
 * zoomed out, separate images a few km apart share one coarse square. */
const extents = new Map<string, Bbox>();
function extendExtent(id: string, f: MapGeoJSONFeature): void {
  const z = Math.min((f as { _z?: number })._z ?? Math.floor(map.getZoom()), FOOTPRINT_MAX_ZOOM);
  const piece = geometryBbox(f.geometry);
  if (piece && placesImage(piece, z)) extents.set(id, union(extents.get(id), piece));
}

/** An image's box: exact once STAC has it, else from the footprint tiles
 * (undefined until either can place it). */
const extentOf = (f: Footprint) => items.cachedBbox(f) ?? extents.get(f.id);

function uniqueFootprints(features: MapGeoJSONFeature[]): Footprint[] {
  const seen = new Map<string, Footprint>();
  for (const f of features) {
    const id = String(f.properties._id);
    if (!seen.has(id)) {
      const fp = fromTileProps(f.properties);
      if (isExcluded(fp)) continue; // hidden on purpose (tiled.ts)
      seen.set(id, fp);
    }
    if (f.properties.collection !== 'planet-opendata') extendExtent(id, f);
  }
  return [...seen.values()];
}

// ---------- captures ----------
const entryOf = new Map<string, Entry>(); // image id -> its row
const entryById = new Map<string, Entry>();
const isCapture = (e: Entry) => e.id.startsWith('capture:');
/** Every scene seen in a capture with each image, across views: a capture
 * partly off screen is still taken out of the selection whole. */
const mates = new Map<string, Set<string>>();
const seenScenes = new Map<string, Footprint>(); // every capture scene seen, by id
function noteMates(members: Footprint[]): void {
  for (const f of members) seenScenes.set(f.id, f);
  const all = new Set<string>();
  for (const f of members) for (const id of mates.get(f.id) ?? [f.id]) all.add(id);
  for (const id of all) mates.set(id, all);
}
/** The list's images, and its rows. */
function setVisible(list: Footprint[]): void {
  state.visible = list;
  entryOf.clear();
  entryById.clear();
  // Grouped with the selected images off screen too, so a strip being
  // panned along links up with the part of it already selected.
  const inList = new Set(list.map((f) => f.id));
  const away = selectedImages().filter((f) => !inList.has(f.id));
  const groups = groupCaptures([...list, ...away], extentOf, (f) => tiledOf(f)?.id);
  state.entries = groups.flatMap((group) => {
    if (group.length > 1) noteMates(group);
    const members = group.filter((f) => inList.has(f.id));
    if (!members.length) return [];
    // A listed tiled capture is a capture card even with one tile in view.
    const capture = members.length > 1 || !!tiledOf(members[0]);
    const e: Entry = { id: capture ? `capture:${members[0].id}` : members[0].id, members };
    for (const f of members) entryOf.set(f.id, e);
    entryById.set(e.id, e);
    return [e];
  });
  // Captures can only be known now (a link selects its scenes first).
  if (state.selection.size) updateMosaics();
}
/**
 * A capture is one image: selecting any of its scenes selects all those in
 * view, and more as they come into view (panning along a strip).
 */
function growSelectedCaptures(): void {
  const picked = (f: Footprint) => [...(mates.get(f.id) ?? [f.id])].some((id) => state.selection.has(id));
  const add = state.entries.flatMap((e) => (e.members.some(picked) ? e.members.filter((f) => !state.selection.has(f.id)) : []));
  if (add.length) void setSelection([...selectedImages(), ...add], { history: 'replace' });
}
/** These images as picks: a capture's scenes together. */
function picks(fs: Footprint[]): Footprint[][] {
  const by = new Map<unknown, Footprint[]>();
  for (const f of fs) {
    const k = mates.get(f.id) ?? f.id;
    let g = by.get(k);
    if (!g) by.set(k, (g = []));
    g.push(f);
  }
  return [...by.values()];
}

/** The images a pick of `f` stands for: every scene seen in its capture
 * (in view or not), or itself. */
const captureOf = (f: Footprint): Footprint[] => {
  const ids = mates.get(f.id);
  return ids ? [...ids].map((id) => seenScenes.get(id) ?? f) : [f];
};
/** Exactly these images, and nothing else, are selected. */
const selectionIs = (fs: Footprint[]) => state.selection.size === fs.length && fs.every((f) => state.selection.has(f.id));

/** The list is newest first (the notable list on the globe: best first). */
/** Selected images stay in the list while on screen and passing the
 * filters, even where the footprint tiles leave them out (low zooms drop
 * small footprints). */
function withSelected(list: Footprint[]): Footprint[] {
  const extra = [...state.selection.values()]
    .filter((s) => s.bbox && !list.some((v) => v.id === s.f.id) && !offscreen(s.f) && passesFilters(s.f))
    .map((s) => s.f);
  return extra.length ? [...list, ...extra] : list;
}
function passesFilters(f: Footprint): boolean {
  return matchesFilters({ collection: f.collection, platform: f.platform, acquisition_end: f.date, gsd: f.gsd }, state.filters);
}

function sortFootprints(list: Footprint[]): Footprint[] {
  return [...list].sort((a, b) => b.date.localeCompare(a.date));
}

// Keep the original list across image switches, including previous/next navigation.
// Restoring its rows immediately lets the sidebar recover its scroll position
// while MapLibre reloads the tiles for the previous camera.
function captureListView(onGlobe: boolean) {
  return {
    /** Left from the globe: Back returns to it, spinning with the notable list. */
    onGlobe,
    camera: {
      center: map.getCenter(), zoom: map.getZoom(),
      bearing: map.getBearing(), pitch: map.getPitch(), roll: map.getRoll(),
    },
    visible: state.visible,
    hidden: state.hidden,
  };
}
let holdListDuringMove = false;
let listView: ReturnType<typeof captureListView> | null = null;

function backToImages(): void {
  if (listView?.onGlobe) return returnToGlobe();
  if (listView) {
    const camera = listView.camera;
    const distance = Math.abs(map.getZoom() - camera.zoom);
    map.stop();
    if (distance > 0.001 || map.getCenter().distanceTo(camera.center) > 0.01 ||
        map.getBearing() !== camera.bearing || map.getPitch() !== camera.pitch || map.getRoll() !== camera.roll) {
      // Keep the saved list in place while intermediate tiles arrive.
      holdListDuringMove = true;
      map.once('moveend', () => { holdListDuringMove = false; });
      // Interpolate the saved centre directly across the globe projection transition.
      map.easeTo({ ...camera, duration: Math.min(1400, 400 + distance * 85) });
    }
    state.zoom = listView.camera.zoom;
    setVisible(sortFootprints(listView.visible));
    state.hidden = listView.hidden;
  }
  void select(null);
}

let footprintsSeen = false;
/** Zooming out from an empty view: the wider view will likely have images,
 * so the list says "Loading" rather than keep "No imagery" until moveend. */
let wideningFromEmpty = false;

// ---------- notable worldwide ----------
// On the spinning globe the list is the notable imagery anywhere (the last
// few months scored by the edge worker, humanitarian and disaster imagery
// first, one image per upload burst or satellite event), not what
// faces the camera: there at once (one small request to the edge worker,
// before any footprint tiles), steady while the globe turns, and complete
// (the low-zoom footprint tiles drop small images: 45 of the newest 100).
// A touch of the map, or a pick, goes back to the images in view.
let newest: Footprint[] | null = null;
let newestLoading: Promise<void> | null = null;
/** The notable list's notes, by collection/id: the chips are redrawn later
 * (building counts) from other copies of the same footprint. */
let notableNotes = new Map<string, NonNullable<Footprint['notable']>>();
/** The list is the notable worldwide (not the images in view). */
let listIsNewest = false;
function loadNewest(): void {
  newestLoading ??= fetchNewest().then(
    (list) => {
      for (const { footprint, bbox } of list) items.rememberBbox(footprint, bbox);
      newest = list.map((n) => n.footprint);
      notableNotes = new Map(newest.flatMap((f) => (f.notable ? [[`${f.collection}/${f.id}`, f.notable] as const] : [])));
      // Waited for (on the globe, or on the way back to it): shown now.
      if (listIsNewest && !state.selection.size) showNewest(newest);
      else if (spinning) refreshFromMap();
    },
    (err) => {
      console.warn(err);
      newestLoading = null; // the footprints in view meanwhile; try again next spin
      if (listIsNewest) {
        listIsNewest = false;
        refreshFromMap();
      }
    },
  );
}
// A fresh visit spins the globe (see spin): start at once.
if (!params.has('lat') && !params.has('item')) loadNewest();

function showNewest(list: Footprint[]): void {
  // The notable list comes best first: keep its order.
  const kept = dedupe(list.filter(passesFilters)).kept;
  setVisible(kept);
  state.hidden = 0;
  renderSidebar();
  items.prefetch(state.visible);
}

/** Opening a link, or the notable list on its way: an empty list, saying
 * "Loading" (see listLoading). */
function showLoading(): void {
  setVisible([]);
  state.hidden = 0;
  renderSidebar();
}

function refreshFromMap(): void {
  if (holdListDuringMove) return;
  // The map is out of sight on the globe, on its way to the linked images.
  if (openingLink) return showLoading();
  state.zoom = map.getZoom();
  // On the way to the selected image: hold the list until the map lands.
  if (flyingToSelected) return renderSidebar();
  // On the globe the notable list, or "Loading" while it is on its way
  // (not the globe's footprints for a moment before it).
  listIsNewest = spinning && !!(newest || newestLoading) && !state.selection.size;
  if (listIsNewest) return newest ? showNewest(newest) : showLoading();
  // Keep the previous list in place while the camera is in flight.
  if (finding && (targetZoom === null || map.isMoving() || !map.isSourceLoaded('footprints'))) return;
  const unique = uniqueFootprints(view.visibleFootprints());
  // Selected images join before de-duplicating: the tiles may hold an OAM
  // copy of a scene but not the original (at low zoom, or not yet rebuilt),
  // and the selected original must then stand in for the copy.
  const { kept, hidden } = dedupe(withSelected(unique), extentOf);
  if (finding) {
    // A user interruption must never trigger another automatic move.
    if (kept.length < 2 && state.zoom > 0.01 && Math.abs(state.zoom - targetZoom!) < 0.01) {
      moveOut(Math.max(0, state.zoom - 2.5));
      return;
    }
    stopFinding();
  }
  setVisible(sortFootprints(kept));
  growSelectedCaptures();
  // Only short lists display a filtered-out count. The unfiltered query
  // can be more expensive than the list query itself at globe zoom.
  state.hidden = state.visible.length < 2 ? Math.max(0, view.countVisibleFootprints() - unique.length) : 0;
  view.setDuplicates(hidden.map((f) => f.id));
  renderSidebar();
  // Everything in view, list order first: a click anywhere should find its
  // placeholder already cached.
  items.prefetch(state.visible);
  const a = active();
  if (a) {
    void items.fetchBboxes(state.visible.slice(0, PAGE * 2));
    preloadNeighbours(a.f);
  }
}

let refreshTimer = 0;
const scheduleRefresh = () => {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(refreshFromMap, 120);
};

// ---------- selection ----------
// Several images can be selected at once (shift-click a card or the map):
// all of them, and their buildings, are on the map together. The one
// picked last is the active one, which the arrows step from.

/**
 * When the app moves the map to the selection (a card or arrow while very
 * zoomed out, a search result, Go to), the list holds still while the map
 * is on its way, and the selection isn't called out of view; where it
 * lands, the list shows the images in view there.
 */
let flyingToSelected = false;
const IMAGE_ZOOM_LIMIT = 17;

/** The list row of the last image picked. */
const activeEntry = () => {
  const a = active();
  return a ? entryOf.get(a.f.id) : undefined;
};

/** The last image picked, or none. */
function active(): Selected | undefined {
  let last: Selected | undefined;
  for (const s of state.selection.values()) last = s;
  return last;
}
const selectedImages = () => [...state.selection.values()].map((s) => s.f);
/** Still selected (not dropped or picked again since). */
const alive = (s: Selected) => state.selection.get(s.f.id) === s;

/** Everything selected, as one box (only the images whose bbox is known). */
function selectionBbox(): Bbox | null {
  let b: Bbox | null = null;
  for (const { bbox } of state.selection.values()) {
    if (!bbox) continue;
    b = b ? [Math.min(b[0], bbox[0]), Math.min(b[1], bbox[1]), Math.max(b[2], bbox[2]), Math.max(b[3], bbox[3])] : [...bbox];
  }
  return b;
}

/** An image picked from the notable list that stands for a group (an
 * uploader's week, a satellite event): the first flight goes to the whole
 * group, so its other images are in view, rather than to the one image. */
let groupView: { id: string; bbox: Bbox } | null = null;

/** The selection's box, or the group's around it (see groupView). */
function landingBbox(): Bbox | null {
  const b = selectionBbox();
  if (!b || !groupView || !state.selection.has(groupView.id)) return b;
  const g = groupView.bbox;
  return [Math.min(b[0], g[0]), Math.min(b[1], g[1]), Math.max(b[2], g[2]), Math.max(b[3], g[3])];
}

/** The latest flight to the selection: one replaced on its way (a group's
 * box arriving after its card's image) lands for nothing. */
let flight = 0;

function zoomToSelected(bbox = landingBbox()): void {
  if (!bbox || !state.selection.size) {
    flyingToSelected = false;
    return;
  }
  flyingToSelected = true;
  if (map.getZoom() < 4) view.preconnectBasemap();
  view.warmBasemap(bbox, IMAGE_ZOOM_LIMIT);
  // Landing tiles for one image (several land at a zoom none of them sets).
  const only = state.selection.size === 1 ? active() : undefined;
  if (only?.bbox) {
    view.warmImagery(only.f, only.bbox, only.nodata, IMAGE_ZOOM_LIMIT);
    if (state.showBuildings) view.warmBuildings(only.f.id, only.bbox, IMAGE_ZOOM_LIMIT);
  }
  // Before fitTo: stopping the flight it replaces ends that one at once.
  const id = ++flight;
  // Opening a link: straight there, no flight from the globe.
  const jump = openingLink;
  fitTo(map, bbox, IMAGE_ZOOM_LIMIT, { toSelected: true }, jump ? 0 : undefined);
  openOnLink();
  const landed = () => {
    if (id !== flight) return;
    groupView = null; // once: zooming to it again (Enter, the button) goes to the image
    // The list for where it landed, once: from the footprint tiles there
    // when they are all in, not rebuilt as each one arrives. (A move by
    // hand meanwhile has ended the hold, see movestart.)
    const show = () => {
      if (id !== flight || !flyingToSelected) return;
      flyingToSelected = false;
      refreshFromMap();
      revealSelected('top'); // the list is new here: its card in sight
    };
    if (map.isSourceLoaded('footprints')) return show();
    const loaded = (e: MapSourceDataEvent) => {
      if (e.sourceId !== 'footprints' || !map.isSourceLoaded('footprints')) return;
      map.off('sourcedata', loaded);
      clearTimeout(timeout);
      show();
    };
    // Not for ever, if a tile hangs.
    const timeout = window.setTimeout(() => {
      map.off('sourcedata', loaded);
      show();
    }, 2000);
    map.on('sourcedata', loaded);
  };
  if (map.isMoving()) map.once('moveend', landed);
  // After a jump the new view's tiles aren't asked for until the next
  // frame: until then the globe's (which leave out small images) look
  // loaded, and would make a list that changes as soon as they come.
  else if (jump) map.once('render', landed);
  else landed();
}
// MapLibre's resize() fires movestart too (the phone's sheet, its browser
// bar, even a fraction of a pixel): that is no move away from the selected
// image. Its own resize observer calls map.resize, so this covers it.
let resizing = false;
const resizeMap = map.resize.bind(map);
map.resize = (...args: Parameters<typeof map.resize>) => {
  resizing = true;
  try {
    return resizeMap(...args);
  } finally {
    resizing = false;
  }
};
map.on('movestart', (e) => {
  if (resizing) return;
  // Any other move (by hand, back to the globe…) ends the hold.
  if (!('toSelected' in e)) flyingToSelected = false;
});

/** The keyboard focus follows the arrow keys to the active card, so Enter
 * (and Tab) carry on from it rather than from wherever the focus was. */
function focusSelected(): void {
  const a = active();
  if (a) cardFor(a.f.id)?.focus({ preventScroll: true });
}

/** Scroll the active image's card into view, if it's in the list. */
/** The active card into the list's view: just far enough when stepping
 * through the list, or at its top for an image opened from elsewhere (a
 * link, search), where a card left at the bottom edge was easily lost when
 * the list got shorter (the phone's sheet). Only the list scrolls. */
function revealSelected(at: 'nearest' | 'top' = 'nearest'): void {
  const a = active();
  const el = a && cardFor(a.f.id);
  const content = $('#content');
  if (!el || !content.contains(el)) return;
  const top = el.getBoundingClientRect().top - content.getBoundingClientRect().top;
  if (at === 'top') content.scrollTop += top;
  else if (top < 0) content.scrollTop += top;
  else if (top + el.offsetHeight > content.clientHeight) content.scrollTop += top + el.offsetHeight - content.clientHeight;
}

/** Select just this image, or none. */
function select(f: Footprint | null, opts: { zoom?: boolean } = {}): Promise<void> {
  if (f) sheet.lower();
  return setSelection(f ? [f] : [], opts);
}

/** Add an image (its whole capture) to the selection, or take it out. */
function toggle(f: Footprint): Promise<void> {
  return toggleAll(captureOf(f));
}

/**
 * The list prefetches bbox, nodata type and placeholder for the images in it,
 * so for those this is synchronous apart from a short wait for /info if it
 * hasn't answered yet. Anything still missing arrives later and is applied
 * without restarting the preview. Images that stay selected carry on as
 * they are; images that leave it stay on the map until a newly selected
 * one is drawn, so switching never shows a blank frame.
 */
async function setSelection(fs: Footprint[], opts: { zoom?: boolean; history?: 'push' | 'replace' } = {}): Promise<void> {
  // Each image with the rest of its capture (from a link or search too).
  fs = [...new Map(fs.flatMap(captureOf).map((f) => [f.id, f])).values()];
  // Picked from the notable list (one image, or one capture's scenes): land
  // on its group, if it stands for one.
  // Only the group's images the filters pass, and only if there are several.
  const noted = listIsNewest ? fs.find((f) => notableNotes.get(`${f.collection}/${f.id}`)?.groupBbox) : undefined;
  const oneCapture = new Set(fs.map((f) => captureOf(f)[0]?.id ?? f.id)).size === 1;
  const shown = noted && oneCapture ? groupShown(noted, notableNotes.get(`${noted.collection}/${noted.id}`)!) : null;
  groupView = noted && shown && shown.count > 1 && shown.bbox ? { id: noted.id, bbox: shown.bbox } : null;
  if (groupView && noted && shown) void selectGroup(noted, shown.members, fs.map((f) => f.id));
  const fromGlobe = spinning || listIsNewest;
  stopFinding();
  stopGlobe();
  const ids = fs.map((f) => f.id);
  const changed = ids.join('\n') !== [...state.selection.keys()].join('\n');
  // On its way to the selection (once a bbox is known): not "out of view" yet.
  flyingToSelected = !!(fs.length && opts.zoom);
  if (flyingToSelected && map.getZoom() < 4) view.preconnectBasemap();
  if (fs.length && !state.selection.size) listView = captureListView(fromGlobe);
  if (!fs.length) listView = null;
  const next = new Map<string, Selected>();
  const fresh: Selected[] = [];
  for (const f of fs) {
    let s = state.selection.get(f.id);
    if (!s) {
      s = { f, bbox: items.cachedBbox(f) ?? null, nodata: true, buildings: null, shown: false, abort: new AbortController() };
      fresh.push(s);
    }
    next.set(f.id, s);
  }
  for (const [id, s] of state.selection) {
    if (next.has(id)) continue;
    s.abort.abort();
    view.setBuildings(id, null);
  }
  state.selection = next;
  // With new images to draw, the ones leaving go once the first is drawn.
  if (!fresh.length) view.hideImages(ids);
  renderBuildingsChip();
  writeUrl(opts.history ?? (changed ? 'push' : 'replace'));
  if (!fs.length) scheduleRefresh(); // drops images only the selection kept in the list
  renderSidebar(); // the cards are marked at once; the images follow
  updateMosaics();
  if (!fs.length) return;
  // Opening a link with the bboxes known: there before the previews load.
  if (openingLink && opts.zoom && selectionBbox()) zoomToSelected();
  const one = fs.length === 1;
  await Promise.all(fresh.map((s) => load(s, { zoom: !!opts.zoom && one })));
  // Already selected, or several at once: go there now.
  if (opts.zoom && (!one || !fresh.length) && state.selection.size) zoomToSelected();
}

/** Selected captures of several OAM tiles as one mosaic each (mosaic.ts). */
let mosaicRun = 0;
let mosaicsFor = '';
function updateMosaics(): void {
  const groups = picks(selectedImages()).map((g) => captureOf(g[0]!)).filter((g) => g.length > 1 || !!tiledOf(g[0]!));
  const key = groups.map((g) => g.map((f) => f.id).join(',')).join('|');
  if (key === mosaicsFor) return;
  mosaicsFor = key;
  const run = ++mosaicRun;
  const extent = extentOf;
  void Promise.all(
    groups.map(async (g) => {
      const nodata = await items.nodataFor(g[0]!);
      const m = await captureMosaic(g, extent, nodata);
      if (!m) return null;
      const lat = (m.bounds[1] + m.bounds[3]) / 2;
      return { tiles: m.tiles, bounds: m.bounds, minzoom: m.minzoom, maxzoom: nativeZoom(g[0]!.gsd, lat), members: [...new Set([...m.ids, ...g.map((f) => f.id)])] };
    }),
  ).then((list) => {
    if (run === mosaicRun) view.setMosaics(list.filter((m) => !!m));
  });
}

/** The rest of a notable group the filters pass, added to the selection
 * once STAC has them (one search), the card's own image staying the active
 * one; unless the selection has changed meanwhile. */
async function selectGroup(f: Footprint, members: GroupMember[], selecting: string[]): Promise<void> {
  const others = members.filter((m) => !selecting.includes(m.id)).map((m) => m.id);
  if (!others.length) return;
  const picked = selecting.join('\n');
  let found: Awaited<ReturnType<typeof fetchFootprints>>;
  try {
    found = await fetchFootprints(f.collection, others);
  } catch (e) {
    console.warn('Could not select the group', e);
    return;
  }
  if ([...state.selection.keys()].join('\n') !== picked || !found.length) return;
  for (const { footprint, bbox } of found) items.rememberBbox(footprint, bbox);
  // Still on its way: the flight takes in the new images (the group's box).
  await setSelection([...found.map((x) => x.footprint), ...selectedImages()], { zoom: flyingToSelected, history: 'replace' });
}

/** One image's preview, placeholder and buildings onto the map. */
async function load(s: Selected, opts: { zoom: boolean }): Promise<void> {
  const { f } = s;
  // The buildings overlay can load independently of the imagery preview.
  void buildingsFor(f).then((b) => showBuildingCount(f, b));
  void buildingsArchive(f).then((b) => {
    showBuildingCount(f, b);
    if (!alive(s)) return;
    s.buildings = b ?? null;
    view.setBuildings(f.id, b?.archive ?? null);
    if (flyingToSelected && state.showBuildings && s.bbox) view.warmBuildings(f.id, s.bbox, IMAGE_ZOOM_LIMIT);
    renderBuildingsChip();
  });
  // Without a prefetched bbox (a shared link, or a click before prefetch got
  // there) wait for STAC too, so the tile source has bounds and doesn't ask
  // for tiles outside the image.
  const stac = fetchStac(f.collection, f.id, s.abort.signal);
  // Dropped from the selection before it is awaited below: aborted, unheard.
  stac.catch(() => undefined);
  // Its tiles and placeholder are cut to the source's outline (edges.ts).
  setClip(f.id, stac.then((info) => (info.outline ? { bbox: info.bbox, outline: info.outline } : null)));
  if (!s.bbox) {
    const info = await stac.catch(() => null);
    if (!alive(s)) return;
    if (info) {
      items.rememberBbox(f, info.bbox);
      s.bbox = info.bbox;
    }
  }
  if (opts.zoom && s.bbox) view.warmBasemap(s.bbox, IMAGE_ZOOM_LIMIT);
  const nodata = await items.nodataFor(f);
  if (!alive(s)) return;
  s.nodata = nodata;
  view.showImage(f, { bbox: s.bbox ?? undefined, nodata }, [...state.selection.keys()]);
  s.shown = true;
  if (s === active()) preloadNeighbours(f);
  renderSidebar();
  if (opts.zoom) zoomToSelected();

  // Full STAC item: the exact bbox, if it wasn't prefetched.
  try {
    const info = await stac;
    if (!alive(s)) return;
    items.rememberBbox(f, info.bbox);
    const hadBbox = !!s.bbox;
    s.f = { ...info.footprint, ...f, sensor: f.sensor || info.footprint.sensor, fileSize: f.fileSize ?? info.footprint.fileSize };
    s.bbox = info.bbox;
    if (!hadBbox) {
      view.setPlaceholder(s.f, info.bbox, nodata);
      if (opts.zoom) zoomToSelected();
    }
    renderSidebar();
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    console.warn(err);
    if (alive(s) && flyingToSelected && !selectionBbox()) {
      flyingToSelected = false; // nowhere to go
      renderSidebar();
    }
  }
}

/** The images either side in the current view: their preview (panel and map
 * placeholder) first in the prefetch queue, and their tiles for this view
 * in the browser cache, so ‹ and › switch without waiting. */
function preloadNeighbours(f: Footprint): void {
  const { previous, next } = imageNavigation(state.entries, entryOf.get(f.id)?.id ?? '');
  const around = [next, previous].flatMap((e) => e?.members.slice(0, 4) ?? []);
  items.prefetchFirst([f, ...around]); // f too: a linked image may not be in the list yet
  for (const s of around) {
    void items.nodataFor(s, 15_000).then((nodata) => view.warmTiles(s, items.cachedBbox(s), nodata));
  }
}

/** The list's arrows and [ ]: the image before or after the active one in
 * the list (with none selected, or the active one not in the list, › starts
 * at the top), selected on its own. The list only holds images in view, so
 * the map stays put, unless it's very zoomed out: then it zooms to the image. */
async function stepImage(direction: 'previous' | 'next'): Promise<void> {
  if (listIsNewest && !state.selection.size) return; // as the disabled ‹ ›
  const target = imageNavigation(state.entries, activeEntry()?.id ?? '')[direction];
  if (!target) return;
  // Past the cards drawn so far: draw the next page, so its card is there.
  const i = state.entries.indexOf(target);
  if (i >= state.limit) state.limit = Math.ceil((i + 1) / PAGE) * PAGE;
  const done = setSelection(target.members, { zoom: veryZoomedOut() });
  revealSelected();
  await done;
}

// ---------- late render changes ----------
// A 16-bit image's stretch can arrive after its card (or the map preview) was
// drawn without it; redraw those.
items.onRenderChange((f) => {
  const e = entryOf.get(f.id);
  const capture = e && isCapture(e) && e.members[0] === f ? cardCache.get(e.id) : undefined;
  for (const el of [cardCache.get(f.id), capture]) {
    const img = el?.querySelector('img');
    if (!el || !img) continue;
    img.removeAttribute('src');
    img.dataset.cleanSrc = items.cardThumbUrl(f);
    observeCleanImages(el);
  }
  // Only once its tiles are on the map: a load still in progress picks the
  // stretch up itself.
  const s = state.selection.get(f.id);
  if (s?.shown) void items.nodataFor(s.f).then((nodata) => {
    if (!alive(s)) return;
    s.nodata = nodata;
    view.showImage(s.f, { bbox: s.bbox ?? undefined, nodata }, [...state.selection.keys()]);
  });
});

// ---------- broken files ----------
items.onProblem(updateChips);

const PROBLEM_CHIP: Record<items.Problem, string> = { empty: 'No data', unreadable: 'Unreadable', unreachable: 'Unavailable' };

/** Countries found for images (see showCountry), kept for redrawing chips. */
const countries = new Map<string, string>();
const buildingCounts = new Map<string, number>();
/** Natural Earth's names, shortened further for a card's one line of chips
 * (the full name is the chip's tooltip). */
const SHORT_COUNTRY: Record<string, string> = {
  'United States of America': 'USA',
  'United Arab Emirates': 'UAE',
  'Central African Rep.': 'CAR',
  'Dem. Rep. Congo': 'DR Congo',
  'Papua New Guinea': 'PNG',
};
const shortCountry = (name: string) => SHORT_COUNTRY[name] ?? name.replace(/ and /g, ' & ');
/** 950, 1.5k, 67k, 1.4M: one decimal below 10, whole numbers above. */
function abbreviate(n: number): string {
  for (const [size, unit] of [[1e6, 'M'], [1e3, 'k']] as const) {
    if (n < size * (unit === 'M' ? 0.9995 : 1)) continue; // 999,950 is 1M, not 1000k
    const v = n / size;
    return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)}${unit}`;
  }
  return String(n);
}
const buildingCountLabel = (count: number) => `${abbreviate(count)} ${count === 1 ? 'building' : 'buildings'}`;

/** The chips fit within the thumbnail height, including late arrivals. */
/** Whether the footprint drawn is the image's real outline. Vantor and
 * Planet always publish one. For OAM, STAC says so ("oam:footprint_source":
 * "mask", recent uploads) or the tiles' shape does; older uploads publish
 * only a bounding box. */
function hasOutline(f: Footprint): boolean {
  return f.collection !== 'openaerialmap' || !!tiledOf(f) || items.hasSourceOutline(f) || view.hasOutline(f.id);
}

/** The image's area: inside the source's outline where it gives one, else
 * from the placeholder's pixel mask, else the bounding box (an upper bound). */
function areaOf(f: Footprint): { m2: number; measured: boolean } | undefined {
  const outline = view.outlineArea(f.id, items.cachedBbox(f));
  return outline !== undefined ? { m2: outline, measured: true } : items.areaOf(f);
}

/** A notable group's images that the filters pass (with their boxes), or
 * just its size if the feed sent no members. */
function groupShown(f: Footprint, n: NonNullable<Footprint['notable']>): { count: number; bbox: Bbox | null; members: GroupMember[] } {
  if (!n.members) return { count: n.group, bbox: n.groupBbox ?? null, members: [] };
  let bbox: Bbox | null = null;
  const members: GroupMember[] = [];
  for (const m of n.members) {
    if (!matchesFilters({ collection: f.collection, platform: m.platform, acquisition_end: m.date, gsd: m.gsd }, state.filters)) continue;
    members.push(m);
    const b = m.bbox;
    if (b) bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : [...b];
  }
  return { count: members.length, bbox, members };
}

/** The notable group an image's card stands for, on the notable list, when
 * the filters pass more than one of its images. */
function shownGroup(f: Footprint): { n: NonNullable<Footprint['notable']>; members: GroupMember[] } | undefined {
  const n = listIsNewest ? notableNotes.get(`${f.collection}/${f.id}`) : undefined;
  if (!n?.members) return undefined;
  const { members } = groupShown(f, n);
  return members.length > 1 ? { n, members } : undefined;
}

/** Detected buildings of notable groups' images, 0 for none, by
 * collection/id: for the group cards' totals. */
const memberBuildings = new Map<string, number>();

/** A group card's totals: its shown images' areas and buildings, added up.
 * Overlapping images (an event's before and after scenes) count twice: a
 * rough size, not the ground covered. Images without a measured area count
 * their bounding box's. Buildings once known for all of them. */
function groupTotals(f: Footprint, members: GroupMember[]): { area: number; measured: boolean; buildings?: number } {
  let area = 0;
  let measured = true;
  let buildings: number | undefined = 0;
  for (const m of members) {
    if (m.area == null) measured = false;
    area += m.area ?? (m.bbox ? bboxArea(m.bbox) : 0);
    const b = memberBuildings.get(`${f.collection}/${m.id}`);
    buildings = b === undefined || buildings === undefined ? undefined : buildings + b;
  }
  return { area, measured, buildings };
}

function bboxArea([w, s, e, n]: Bbox): number {
  return (e - w) * 111_320 * Math.cos((((s + n) / 2) * Math.PI) / 180) * (n - s) * 110_574;
}

/** Fetch the building counts of a group card's images, then redraw it. */
function loadGroupBuildings(f: Footprint): void {
  const n = notableNotes.get(`${f.collection}/${f.id}`);
  const todo = (n?.members ?? []).filter((m) => !memberBuildings.has(`${f.collection}/${m.id}`));
  if (!todo.length) return;
  void Promise.all(todo.map((m) =>
    buildingsFor({ ...f, id: m.id }).then((b) => memberBuildings.set(`${f.collection}/${m.id}`, b?.count ?? 0)),
  )).then(() => updateChips(f));
}

/** On the notable list: how many of an image's group the filters pass. */
function notableChipsHtml(f: Footprint): string {
  const n = listIsNewest ? notableNotes.get(`${f.collection}/${f.id}`) : undefined;
  if (!n) return '';
  const { count } = groupShown(f, n);
  const more = count > 1
    ? `<span class="chip scenes" title="${count} images ${n.satellite ? 'of this event' : 'from this uploader that week'}${count < n.group ? ` (${n.group} without the filters)` : ''}; this is the one picked">${count} images</span>` : '';
  return more;
}

function chipsHtml(f: Footprint): string {
  const a = areaOf(f);
  const p = items.problemOf(f);
  const country = countries.get(f.id);
  const group = shownGroup(f);
  const totals = group && groupTotals(f, group.members);
  const buildings = totals ? totals.buildings : buildingCounts.get(`${f.collection}/${f.id}`);
  const areaChip = totals
    ? `<span class="chip" title="The ${group!.members.length} images' areas added up${totals.measured ? '' : ', some from their bounding boxes'}; where they overlap it counts twice">${fmtArea(totals.area)}</span>`
    : a ? `<span class="chip" title="${a.measured ? 'Area covered by the image' : 'Area of the bounding box: the image covers no more than this'}">${fmtArea(a.m2)}</span>` : '';
  return notableChipsHtml(f) + [
    `<span class="chip gsd">${fmtGsd(f.gsd)}</span>`,
    areaChip,
    `<span class="chip">${platformLabel(f.platform)}</span>`,
    p ? `<span class="chip problem">${PROBLEM_CHIP[p]}</span>` : '',
    country ? `<span class="chip country" title="${esc(country)}: approximate country at the image centre, including nearby coastal waters">${esc(shortCountry(country))}</span>` : '',
    buildings ? `<span class="chip buildings" title="${buildings.toLocaleString()} detected buildings${totals ? ` in the ${group!.members.length} images, added up; where they overlap they count twice` : ''}">${buildingCountLabel(buildings)}</span>` : '',
  ].join('');
}

/** Zero is kept too (none found, or not processed): a capture's total waits
 * for all its scenes. Not a failed request (undefined), nor in place of a
 * count already known. */
function showBuildingCount(f: Footprint, buildings: Buildings | null | undefined): void {
  if (buildings === undefined) return;
  const count = buildings ? buildings.count : 0;
  const key = `${f.collection}/${f.id}`;
  if (count == null || buildingCounts.get(key) === count || (count === 0 && buildingCounts.has(key))) return;
  buildingCounts.set(key, count);
  updateChips(f);
}

/** A capture's chips: its scenes' resolution, how many, and their combined
 * area and buildings (once known for all of them). */
function captureChipsHtml(e: Entry): string {
  const f = e.members[0];
  // A listed tiled capture is one image: its area is the whole capture's,
  // inside its outline, and its tiles go uncounted.
  const tiled = tiledOf(f);
  const areas = e.members.map(areaOf);
  const area = tiled
    ? { m2: tiled.area, measured: true }
    : areas.every(Boolean) ? { m2: areas.reduce((n, a) => n + a!.m2, 0), measured: areas.every((a) => a!.measured) } : undefined;
  const counts = e.members.map((m) => buildingCounts.get(`${m.collection}/${m.id}`));
  const buildings = counts.every((n) => n !== undefined) ? counts.reduce((n, c) => n! + c!, 0) : undefined;
  const country = countries.get(f.id);
  return [
    `<span class="chip gsd">${fmtGsd(f.gsd)}</span>`,
    tiled ? '' : isSurvey(e.members)
      ? `<span class="chip scenes" title="${e.members.length} images of one drone survey${surveyDates(e.members)}, shown together">${e.members.length} images</span>`
      : `<span class="chip scenes" title="Delivered as ${e.members.length} scenes from one satellite pass, shown together">${e.members.length} scenes</span>`,
    area ? `<span class="chip" title="${area.measured ? 'Area covered by the image' : 'Area of the bounding boxes: the image covers no more than this'}">${fmtArea(area.m2)}</span>` : '',
    `<span class="chip">${platformLabel(f.platform)}</span>`,
    country ? `<span class="chip country" title="${esc(country)}: approximate country at the first scene's centre, including nearby coastal waters">${esc(shortCountry(country))}</span>` : '',
    buildings ? `<span class="chip buildings" title="${buildings.toLocaleString()} detected buildings">${buildingCountLabel(buildings)}</span>` : '',
  ].join('');
}

/** A survey's capture dates, if more than one day: ", 7-24 Nov 2022". */
function surveyDates(members: Footprint[]): string {
  const days = members.map((f) => f.date.slice(0, 10)).filter(Boolean).sort();
  if (!days.length || days[0] === days[days.length - 1]) return '';
  const fmt = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  return `, captured ${fmt(days[0])} to ${fmt(days[days.length - 1])}`;
}

/** Redraw one image's chips in place, and its capture's. */
function updateChips(f: Footprint): void {
  const el = cardCache.get(f.id);
  const chips = el?.querySelector('.chips');
  if (el && chips) {
    const html = chipsHtml(f);
    chips.innerHTML = html;
    cardChips.set(el, html);
  }
  const e = entryOf.get(f.id);
  const captureChips = e && isCapture(e) ? cardCache.get(e.id)?.querySelector('.chips') : undefined;
  if (captureChips) captureChips.innerHTML = captureChipsHtml(e!);
}

// ---------- true outlines ----------
// Only where the source gives just a bounding box: a real outline from the
// source is already drawn, and closer than one traced from the mask.
items.onShape((f, g) => {
  if (!hasOutline(f)) view.addShape(f, g);
  updateChips(f); // its area is now measured
});

// ---------- sidebar ----------
function options(list: Array<[string, string]>, value: string, any: string): string {
  return [`<option value="">${any}</option>`, ...list.map(([v, l]) => `<option value="${v}" ${v === value ? 'selected' : ''}>${l}</option>`)].join('');
}

function renderFilters(): void {
  const f = state.filters;
  $('#filters').innerHTML = `
    <select data-filter="source" aria-label="Source">${options(SOURCES, f.source, 'All sources')}</select>
    <select data-filter="platform" aria-label="Platform">${options(PLATFORMS, f.platform, 'All platforms')}</select>
    <select data-filter="date" aria-label="Capture date">${options(DATES, f.date, 'All dates')}</select>
    <select data-filter="resolution" aria-label="Resolution">${options(RESOLUTIONS, f.resolution, 'Any resolution')}</select>
    ${activeFilterCount(f) ? '<button class="link" data-action="clear-filters">Reset</button>' : ''}`;
  document
    .querySelectorAll<HTMLSelectElement>('#filters select')
    .forEach((s) => s.classList.toggle('active', s.value !== DEFAULT_FILTERS[s.dataset.filter as keyof typeof DEFAULT_FILTERS]));
}

/** A card's title: on the worldwide list without "(pre-event)" or
 * "(post-event)", which matter where an event's scenes are side by side. */
function cardTitle(f: Footprint): string {
  const e = entryOf.get(f.id);
  const t = (e && isCapture(e) && e.members[0] === f && isSurvey(e.members) && surveyName(e.members)) || displayTitle(f);
  return listIsNewest ? t.replace(/\s*\((?:pre|post)[- ]event\)\s*$/i, '') : t;
}

/** Redraw a cached card's title if the list it's in calls for another. */
function retitle(el: HTMLLIElement, f: Footprint): void {
  const box = el.querySelector('.title');
  const t = cardTitle(f);
  if (box && box.textContent !== t) box.textContent = t;
}

/** The ⓘ on each card: the image's details (details.ts). Out of the tab
 * order: the I key does the same for the active image. */
const CARD_INFO = `<button type="button" class="card-info" tabindex="-1" aria-label="Image details" title="Image details (I)"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 7.2v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="4.9" r="0.95" fill="currentColor"/></svg></button>`;

function captureCard(e: Entry): string {
  const f = e.members[0];
  // A listed tiled capture's picture is all of it, made with the list.
  const tiled = tiledOf(f);
  const src = tiled?.picture ? new URL(`tiled/${tiled.id}.webp`, document.baseURI).href : items.cardThumbUrl(f);
  const thumb = `<img data-clean-src="${esc(src)}" alt="" decoding="async" />`;
  return `<li class="card capture" data-id="${esc(e.id)}" tabindex="0">
    ${thumb}
    <div class="meta">
      <div class="title" title="${esc(f.title)}">${esc(cardTitle(f))}</div>
      <div class="sub">${esc(displaySub(f)) || '&nbsp;'}</div>
      <div class="chips">${captureChipsHtml(e)}</div>
    </div>${CARD_INFO}</li>`;
}

function card(f: Footprint): string {
  const thumb = `<img data-clean-src="${esc(items.cardThumbUrl(f))}" alt="" decoding="async" />`;
  return `<li class="card" data-id="${esc(f.id)}" tabindex="0">
    ${thumb}
    <div class="meta">
      <div class="title" title="${esc(f.title)}">${esc(cardTitle(f))}</div>
      <div class="sub">${esc(displaySub(f)) || '&nbsp;'}</div>
      <div class="chips">${chipsHtml(f)}</div>
    </div>${CARD_INFO}</li>`;
}

/** While footprint tiles for this view are still loading (first visit, or a
 * fast zoom out to tiles not fetched yet), or the list is held for the map
 * on its way to the selection, "no imagery" would be wrong; the list is
 * refreshed once they're in, or it has landed. */
const listLoading = () => !finding && !state.visible.length && (openingLink || flyingToSelected || (listIsNewest && !newest) || !footprintsSeen || wideningFromEmpty || !map.isSourceLoaded('footprints'));

// Calculate the destination first so the camera can make one eased move.
let finding = false;
let targetZoom: number | null = null;
let request = 0;
let findTimer = 0;
function stopFinding() {
  request++;
  finding = false;
  targetZoom = null;
  clearTimeout(findTimer);
}
function moveOut(zoom: number) {
  targetZoom = zoom;
  const duration = Math.min(1900, 650 + (map.getZoom() - zoom) * 145);
  map.easeTo({ zoom, duration, easing: t => t * t * (3 - 2 * t) }, { nearby: true });
}
async function findNearby() {
  stopGlobe();
  const id = ++request;
  finding = true;
  renderSidebar();
  findTimer = window.setTimeout(() => {
    stopFinding();
    renderSidebar();
  }, 18000);
  const entries = await loadCatalogue().catch(() => []);
  if (request !== id) return;
  const skip = new Set(state.visible.flatMap(f => [f.id, ...(f.alsoIn ?? []).map(d => d.id)]));
  const el = map.getContainer();
  const current = map.getZoom();
  const zoom = nearbyZoom(entries, state.filters, skip, map.getCenter(), el.clientWidth, el.clientHeight, current);
  moveOut(zoom ?? Math.max(0, current - 3));
}
map.on('movestart', event => {
  if (finding && !('nearby' in event)) stopFinding();
});
let nearbyKey = '';
function discovery() {
  if (!finding && state.visible.length > 1) return null;
  const limit = map.getZoom() < 0.01;
  const key = JSON.stringify([limit, finding]);
  const existing = $('#content').querySelector<HTMLElement>('.discovery');
  if (existing && key === nearbyKey) return existing;
  nearbyKey = key;
  const box = document.createElement('section');
  box.className = 'discovery';
  if (finding) {
    box.innerHTML = '<div role="status">Looking nearby… <button class="link" data-action="cancel-nearby">Stop</button></div>';
    return box;
  }
  box.innerHTML = `
    ${limit ? '<p>Rotate the globe to explore another area.</p>' :
      `<button class="link nearby" data-action="nearby">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.8"/><path d="M12.5 12.5 18 18M5.5 8h5"/>
        </svg>Find nearby imagery</button>`}`;
  return box;
}

function renderList(): string {
  if (!state.visible.length) {
    if (listLoading()) return '<div class="empty"><p>Loading imagery…</p></div>';
    return '';
  }
  return LIST;
}

// The list is reconciled rather than re-rendered: each image keeps one <li>
// (and its loaded thumbnail) for as long as it stays in the cache, and map
// moves only add, remove or reorder nodes.
const LIST = '__list__';
const cardCache = new Map<string, HTMLLIElement>();
const cardsToCheckForBuildings = new WeakMap<Element, Footprint[]>();
const buildingsObserver = new IntersectionObserver((entries, observer) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    observer.unobserve(target);
    for (const f of cardsToCheckForBuildings.get(target) ?? []) {
      void buildingsFor(f).then((buildings) => showBuildingCount(f, buildings));
      if (notableNotes.get(`${f.collection}/${f.id}`)?.members) loadGroupBuildings(f);
    }
  }
}, { root: document.getElementById('content'), rootMargin: '200px 0px' });

// Load boundaries only when the first list card has coordinates. The map
// can keep drawing while the worker decodes and indexes the atlas.
let countryWorker: Worker | undefined;
const countryRequested = new Set<string>();
function updateCountry(f: Footprint): void {
  const e = entryOf.get(f.id);
  // Only for images with a card: their own, or (first scene) their capture's.
  const carded = cardCache.has(f.id) || (!!e && isCapture(e) && e.members[0] === f && cardCache.has(e.id));
  const bounds = items.cachedBbox(f);
  if (!carded || !bounds || countryRequested.has(f.id)) return;
  if (!countryWorker) {
    countryWorker = new CountryWorker();
    countryWorker.onmessage = ({ data }) => showCountry(data.id, data.name);
  }
  countryRequested.add(f.id);
  countryWorker.postMessage({ id: f.id, bounds });
}

function showCountry(id: string, name: string): void {
  if (countries.get(id) === name) return;
  countries.set(id, name);
  const f = state.visible.find((v) => v.id === id) ?? state.selection.get(id)?.f;
  if (f) updateChips(f);
}
items.onBbox((f) => {
  updateCountry(f);
  updateChips(f); // the bounding-box area, until the mask is in
  // Grouping goes by whether boxes touch: an exact box can join images the
  // footprint tiles' partial outlines left apart (Zanzibar's grid came out
  // as three surveys), and can show two uploads to be one (dedupe).
  if (f.collection === 'openaerialmap' && entryOf.has(f.id)) scheduleRefresh();
});

/** The chips each cached card was drawn with: redrawn when they would differ
 * (the filters change a notable group's count; off the notable list it has none). */
const cardChips = new WeakMap<HTMLLIElement, string>();
function cardElement(f: Footprint): HTMLLIElement {
  let el = cardCache.get(f.id);
  if (el) {
    retitle(el, f);
    const chips = chipsHtml(f);
    if (cardChips.get(el) !== chips) {
      const box = el.querySelector('.chips');
      if (box) box.innerHTML = chips;
      cardChips.set(el, chips);
    }
  }
  if (!el) {
    const tpl = document.createElement('template');
    tpl.innerHTML = card(f).trim();
    el = tpl.content.firstElementChild as HTMLLIElement;
    cardCache.set(f.id, el);
    cardChips.set(el, chipsHtml(f));
    updateCountry(f);
    observeCleanImages(el);
    if (!buildingCounts.has(`${f.collection}/${f.id}`) || notableNotes.get(`${f.collection}/${f.id}`)?.members) {
      cardsToCheckForBuildings.set(el, [f]);
      buildingsObserver.observe(el);
    }
  }
  return el;
}

/** A capture's card. Remade when its scenes in the list change (panning
 * can bring more of a strip into view). */
function captureElement(e: Entry): HTMLLIElement {
  const scenes = e.members.map((f) => f.id).join(',');
  let el = cardCache.get(e.id);
  if (el && el.dataset.scenes === scenes) retitle(el, e.members[0]);
  if (el?.dataset.scenes !== scenes) {
    if (el) buildingsObserver.unobserve(el);
    const tpl = document.createElement('template');
    tpl.innerHTML = captureCard(e).trim();
    el = tpl.content.firstElementChild as HTMLLIElement;
    el.dataset.scenes = scenes;
    cardCache.set(e.id, el);
    updateCountry(e.members[0]);
    observeCleanImages(el);
    const unknown = e.members.filter((f) => !buildingCounts.has(`${f.collection}/${f.id}`));
    if (unknown.length) {
      cardsToCheckForBuildings.set(el, unknown);
      buildingsObserver.observe(el);
    }
  }
  return el;
}

/** The card an image shows in: its own, or its capture's while closed. */
function cardFor(id: string): HTMLLIElement | undefined {
  const e = entryOf.get(id);
  return e && isCapture(e) ? cardCache.get(e.id) : cardCache.get(id);
}

// Adds the next page once the end of the list is near (the button stays for
// keyboard users and in case the observer doesn't fire).
const moreObserver = new IntersectionObserver(
  (entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    state.limit += PAGE;
    renderSidebar();
  },
  { root: document.getElementById('content'), rootMargin: '400px' },
);

/** Where the active card sits in the list's view, while it is on screen. */
let selAnchor: { id: string; top: number } | null = null;
function visibleTop(el: HTMLElement, content: HTMLElement): number | null {
  const top = el.getBoundingClientRect().top - content.getBoundingClientRect().top;
  return top > -el.offsetHeight && top < content.clientHeight ? top : null;
}
/** Kept up to date as the list is drawn and scrolled; left as it was while
 * the card isn't in the list. */
function rememberAnchor(): void {
  const id = active()?.f.id;
  const el = id ? cardFor(id) : undefined;
  const content = $('#content');
  if (!id || !el || !content.contains(el)) return;
  const top = visibleTop(el, content);
  selAnchor = top === null ? null : { id, top };
}
$('#content').addEventListener('scroll', rememberAnchor, { passive: true });

function reconcileList(content: HTMLElement): void {
  let ul = content.querySelector<HTMLUListElement>(':scope > ul.cards');
  if (!ul) {
    content.innerHTML = '<ul class="cards"></ul><div class="more-slot"></div>';
    ul = content.querySelector<HTMLUListElement>(':scope > ul.cards')!;
  }
  const list = state.entries;
  const sel = active()?.f.id;
  // The active card holds its place on screen while cards come and go
  // around it (the map moved to it, or was panned): measured before, and the
  // list scrolled by however far it moved. If the list was briefly replaced
  // (Loading imagery… while the view's footprints arrive), the place it last
  // had is used.
  const selEl = sel ? cardFor(sel) : undefined;
  const top = () => selEl!.getBoundingClientRect().top - content.getBoundingClientRect().top;
  if (selAnchor && selAnchor.id !== sel) selAnchor = null;
  const anchor = selEl?.parentElement === ul ? visibleTop(selEl, content) : selAnchor?.top ?? null;
  const at = sel ? list.findIndex((e) => e.members.some((f) => f.id === sel)) : -1;
  if (anchor !== null && at >= state.limit) state.limit = Math.ceil((at + 1) / PAGE) * PAGE;
  const entries = list.slice(0, state.limit);
  void items.fetchBboxes(list.slice(0, Math.max(state.limit, PAGE * 2)).flatMap((e) => e.members));
  entries.forEach((e, i) => {
    const el = isCapture(e) ? captureElement(e) : cardElement(e.members[0]);
    const picked = e.members.some((f) => state.selection.has(f.id));
    el.classList.toggle('selected', picked);
    el.setAttribute('aria-current', String(picked));
    if (ul.children[i] !== el) ul.insertBefore(el, ul.children[i] ?? null);
  });
  while (ul.children.length > entries.length) ul.lastElementChild!.remove();
  // (Not if its card changed: a capture opened or closed under it.)
  if (anchor !== null && selEl?.parentElement === ul) content.scrollTop += top() - anchor;
  rememberAnchor();
  const rest = list.length - state.limit;
  const slot = content.querySelector<HTMLElement>('.more-slot')!;
  slot.innerHTML = rest > 0 ? `<button class="more" data-action="more">Show ${Math.min(PAGE, rest)} more</button>` : '';
  moreObserver.disconnect();
  if (rest > 0) moreObserver.observe(slot);
  if (cardCache.size > 600) {
    const keep = new Set(list.flatMap((e) => [e.id, ...e.members.map((f) => f.id)]));
    for (const [id, el] of cardCache) {
      if (keep.has(id)) continue;
      buildingsObserver.unobserve(el);
      cardCache.delete(id);
    }
  }
}

// ---------- detected buildings: a chip on the map ----------
// Shown only for images that have buildings (few, so far). It is the layer's
// key (magenta swatch, count) and its switch, next to what it controls.
const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7c2 0 3.8.7 5.3 1.7M22 12s-3.6 7-10 7c-2 0-3.8-.7-5.3-1.7"/><path d="M3 3l18 18"/></svg>';
function renderBuildingsChip(): void {
  const chip = $<HTMLButtonElement>('#buildings-chip');
  const found = [...state.selection.values()].flatMap((s) => (s.buildings ? [s.buildings] : []));
  chip.hidden = !found.length;
  if (!found.length) return;
  const on = state.showBuildings;
  const total = found.every((b) => b.count != null) ? found.reduce((n, b) => n + b.count!, 0) : null;
  const count = total != null ? buildingCountLabel(total) : 'Buildings';
  const html = `<span class="swatch"></span><span>${count}</span>${on ? EYE : EYE_OFF}`;
  if (chip.innerHTML !== html) chip.innerHTML = html;
  chip.classList.toggle('off', !on);
  chip.setAttribute('aria-pressed', String(on));
  chip.title = on ? 'Hide detected buildings' : 'Show detected buildings';
}


function renderSidebar(): void {
  const countLabel = $('#count');
  countLabel.hidden = listLoading();
  const count = state.entries.length;
  // Previous/next beside the count: through the list, in its order.
  const nav = imageNavigation(state.entries, activeEntry()?.id ?? '');
  // Not on the spinning globe: the newest list is no place to step through.
  const browsing = listIsNewest && !state.selection.size;
  $<HTMLButtonElement>('#prev-image').disabled = browsing || count < 2 || !nav.previous;
  $<HTMLButtonElement>('#next-image').disabled = browsing || count < 2 || !nav.next;
  const hidden = state.hidden && count < 2 ? ` · ${state.hidden.toLocaleString()} filtered out` : '';
  const label = !count ? (state.hidden || listIsNewest ? 'No matching imagery' : 'No imagery in view')
    : listIsNewest && !activeEntry() ? '' : nav.label;
  countLabel.textContent = label + hidden;
  const content = $('#content');
  content.classList.toggle('notable-list', listIsNewest); // no ⓘ on its cards
  const html = renderList();
  if (html === LIST) reconcileList(content);
  else if (html) content.innerHTML = html;
  else if (!content.firstElementChild?.classList.contains('discovery')) content.replaceChildren();
  const old = content.querySelector('.discovery');
  const next = state.visible.length <= SHORT_LIST && !spinning && !listLoading() ? discovery() : null;
  if (old !== next) {
    old?.remove();
    if (next) content.append(next);
  }
  observeCleanImages(content);
  renderSelectionBar();
}

/**
 * A line under the list header while several images are selected, or a
 * selected one isn't in the list (panned or zoomed away from, or hidden by a
 * filter): how many, and buttons to go to them all or clear the selection.
 */
let selectionBarFor = '';
/** Not in the list, and not about to be: off screen, or on screen but left
 * out once the footprints for the view are in (a filter hides it). Never
 * while the map is on its way to it, or still loading the view's footprints,
 * when the list hasn't caught up yet. */
function outOfView(f: Footprint): boolean {
  if (state.visible.some((v) => v.id === f.id) || flyingToSelected) return false;
  return offscreen(f) || (!map.isMoving() && map.isSourceLoaded('footprints'));
}
function offscreen(f: Footprint): boolean {
  const b = items.cachedBbox(f) ?? state.selection.get(f.id)?.bbox;
  const m = map.getBounds();
  return !!b && (b[2] < m.getWest() || b[0] > m.getEast() || b[3] < m.getSouth() || b[1] > m.getNorth());
}
function renderSelectionBar(): void {
  const el = $('#selection-bar');
  // A capture's scenes count as one image, out of the list only if all are.
  const groups = picks(selectedImages());
  const n = groups.length;
  const out = groups.filter((g) => g.every(outOfView)).length;
  const one = n === 1;
  const text = !n || (one && !out) ? ''
    : n === 1 ? 'The selected image isn’t in the list'
    : `${n} images selected${out ? ` · ${out} not in the list` : ''}`;
  if (text === selectionBarFor) return;
  selectionBarFor = text;
  el.hidden = !text;
  el.innerHTML = text
    ? `<span>${text}</span>
       <button class="link" data-action="zoom" title="Show ${n === 1 ? 'it' : 'them all'} on the map (Enter)">Go to</button>
       <button class="link" data-action="clear-selection" title="Clear the selection (Esc)">Clear</button>`
    : '';
}

// ---------- actions ----------
async function onAction(action: string): Promise<void> {
  switch (action) {
    case 'nearby':
      return findNearby();
    case 'cancel-nearby':
      stopFinding();
      map.stop();
      renderSidebar();
      return;
    case 'clear-filters':
      state.filters = { ...DEFAULT_FILTERS };
      applyFilters();
      return;
    case 'more':
      state.limit += PAGE;
      renderSidebar();
      return;
    case 'prev':
      return stepImage('previous');
    case 'next':
      return stepImage('next');
    case 'zoom':
      zoomToSelected();
      return;
    case 'clear-selection':
      void select(null);
      return;
  }
}

function applyFilters(): void {
  stopFinding();
  state.limit = PAGE;
  view.setFilters(state.filters);
  renderFilters();
  writeUrl();
  // Layer filters apply on the next render. During the spin the sidebar
  // refresh checks for filter changes even while someone is reading it.
  if (!spinning) map.once('idle', refreshFromMap);
  map.triggerRepaint();
}

/** Picking a card selects its image alone, and zooms to it only when the
 * map is very zoomed out; otherwise the map stays put. Picking the only
 * selected card again goes to it. With shift (or ⌘/Ctrl) it is added to the
 * selection, or taken out. */
type Modifiers = { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };
const adding = (e: Modifiers) => e.shiftKey || e.metaKey || e.ctrlKey;
function openCard(f: Footprint, e: Modifiers) {
  if (adding(e)) return void toggle(f);
  if (state.selection.size === 1 && state.selection.has(f.id)) return zoomToSelected();
  void select(f, { zoom: veryZoomedOut() });
}
/** The same for a capture's card, with all its scenes. */
function openCapture(c: Entry, e: Modifiers) {
  if (adding(e)) return void toggleAll(c.members);
  if (selectionIs(captureOf(c.members[0]))) return zoomToSelected();
  void setSelection(c.members, { zoom: veryZoomedOut() });
}
/** Add these images to the selection, or take them out (with the rest of
 * their captures) if all are in it. */
function toggleAll(fs: Footprint[]): Promise<void> {
  fs = fs.flatMap(captureOf);
  const ids = new Set(fs.map((f) => f.id));
  const rest = selectedImages().filter((s) => !ids.has(s.id));
  return setSelection(fs.every((f) => state.selection.has(f.id)) ? rest : [...rest, ...fs], { history: 'replace' });
}
/**
 * The details dialog (details.ts): for a card's ⓘ, that card's image (a
 * capture's: the active scene if it is one of them, else its first, with
 * arrows through them all); otherwise the active image, with its capture's
 * scenes if it has any.
 */
function showDetails(from?: HTMLElement): void {
  let scenes: Footprint[];
  let at: string | undefined = active()?.f.id;
  if (from) {
    const { capture, image } = cardTarget(from);
    scenes = capture ? capture.members : image ? [image] : [];
    if (!capture) at = image?.id;
  } else {
    const a = active();
    if (!a) return;
    const e = entryOf.get(a.f.id);
    scenes = e && e.members.length > 1 && e.members.some((m) => m.id === a.f.id) ? e.members : [a.f];
  }
  const index = Math.max(0, scenes.findIndex((s) => s.id === at));
  openDetails(scenes, index, detailsExtras);
}

function detailsExtras(f: Footprint): DetailsExtras {
  const s = state.selection.get(f.id);
  // As writeUrl spells it, but with the slash left as it is: easier to read.
  const link = `${location.origin}${location.pathname}#item=${encodeURIComponent(f.collection)}/${encodeURIComponent(f.id)}`;
  return {
    area: areaOf(f),
    buildings: s?.buildings?.count ?? buildingCounts.get(`${f.collection}/${f.id}`),
    country: countries.get(f.id),
    nodata: s?.nodata,
    link,
  };
}

/** What a card's id stands for: a capture, or an image in the list. */
function cardTarget(el: HTMLElement | null): { capture?: Entry; image?: Footprint } {
  const id = el?.closest<HTMLElement>('.card')?.dataset.id;
  if (!id) return {};
  const e = entryById.get(id);
  if (e && isCapture(e)) return { capture: e };
  const image = state.visible.find((v) => v.id === id);
  return image ? { image } : {};
}
function veryZoomedOut(): boolean {
  return map.getZoom() < 3;
}

/**
 * Touch screens have no shift key: holding a finger still on a card or an
 * image for half a second adds it to the selection (or takes it out), as a
 * shift-click does. The click that ends the press is ignored. (Not the
 * contextmenu event: iOS Safari doesn't send one for a long press.)
 */
let longPressedAt = -Infinity;
const afterLongPress = () => performance.now() - longPressedAt < 800;
function onLongPress(el: HTMLElement, fire: (x: number, y: number, target: EventTarget | null) => boolean): void {
  let timer = 0;
  let start: { x: number; y: number } | null = null;
  const cancel = () => {
    clearTimeout(timer);
    start = null;
  };
  el.addEventListener('pointerdown', (e) => {
    cancel(); // a second finger (a pinch) is no long press
    if (e.pointerType !== 'touch' || !e.isPrimary) return;
    const { clientX: x, clientY: y, target } = e;
    start = { x, y };
    timer = window.setTimeout(() => {
      start = null;
      if (!fire(x, y, target)) return;
      longPressedAt = performance.now();
      navigator.vibrate?.(15);
    }, 500);
  });
  // Moving the finger (scrolling the list, panning the map) isn't a press.
  el.addEventListener('pointermove', (e) => {
    if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
  });
  el.addEventListener('pointerup', cancel);
  el.addEventListener('pointercancel', cancel);
  // Android's own long-press menu (copy, save image…) would open on top.
  el.addEventListener('contextmenu', (e) => {
    if (start || afterLongPress()) e.preventDefault();
  });
}

const sidebar = $('#sidebar');
onLongPress($('#content'), (_x, _y, target) => {
  const { capture, image } = cardTarget(target as HTMLElement | null);
  if (capture) void toggleAll(capture.members);
  else if (image) void toggle(image);
  return !!(capture || image);
});
sidebar.addEventListener('click', (e) => {
  if (afterLongPress()) return;
  const el = e.target as HTMLElement;
  const button = el.closest<HTMLElement>('[data-action]');
  if (button) return void onAction(button.dataset.action!);
  if (el.closest('.card-info')) return showDetails(el);
  const { capture, image } = cardTarget(el);
  if (capture) openCapture(capture, e);
  else if (image) openCard(image, e);
});
// A double-click on a card zooms to it, and a shift-click adds it; neither
// should also select the card's words. (A plain press-and-drag still does.)
sidebar.addEventListener('mousedown', (e) => {
  if ((e.detail > 1 || e.shiftKey) && (e.target as HTMLElement).closest('.card')) e.preventDefault();
});
sidebar.addEventListener('keydown', (e) => {
  const button = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (button && e.key === 'Enter') return void onAction(button.dataset.action!);
  if (e.key !== 'Enter') return;
  const { capture, image } = cardTarget(e.target as HTMLElement);
  if (capture) openCapture(capture, e);
  else if (image) openCard(image, e);
});
/** Hovered, so likely to be picked next: highlight it (with its capture's
 * other scenes) and warm it (beyond the prefetch cap). */
function hovered(id: string | null): void {
  const e = id ? entryById.get(id) ?? entryOf.get(id) : undefined;
  const image = id ? state.visible.find((v) => v.id === id) : undefined;
  const fs = e ? e.members : image ? [image] : [];
  view.setHover(fs.length ? fs.map((f) => f.id) : id);
  if (fs.length) items.prefetchFirst(fs.slice(0, 6));
  // Its buildings archive's header and directories, so they draw on a click
  // with only their tiles still to fetch.
  if (state.showBuildings) for (const f of fs.slice(0, 2)) prepareBuildings(f);
}
sidebar.addEventListener('mouseover', (e) => {
  hovered((e.target as HTMLElement).closest<HTMLElement>('.card')?.dataset.id ?? null);
});
sidebar.addEventListener('mouseleave', () => view.setHover(null));
$('#buildings-chip').addEventListener('click', () => {
  state.showBuildings = !state.showBuildings;
  view.setBuildingsVisible(state.showBuildings);
  renderBuildingsChip();
});
sidebar.addEventListener('change', (e) => {
  const el = e.target as HTMLSelectElement;
  if (el.dataset.filter) {
    state.filters = { ...state.filters, [el.dataset.filter]: el.value };
    applyFilters();
  }
});

/** ← ↑ and [ for the previous image, → ↓ and ] for the next. Caught before
 * the map sees them, so the arrows step through images rather than pan
 * (+ and − still zoom). Not while typing or choosing in a menu. */
const STEP_KEYS: Record<string, 'previous' | 'next'> = {
  ArrowLeft: 'previous', ArrowUp: 'previous', '[': 'previous',
  ArrowRight: 'next', ArrowDown: 'next', ']': 'next',
};
window.addEventListener('keydown', (e) => {
  if (detailsOpen()) return; // its own keys (details.ts), and Esc closes it
  if (e.target instanceof HTMLElement && e.target.matches('input, select, textarea')) return;
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  if ((e.key === 'i' || e.key === 'I') && !e.shiftKey && active()) {
    e.preventDefault();
    showDetails();
    return;
  }
  const direction = STEP_KEYS[e.key];
  if (direction) {
    e.preventDefault(); // nor scroll the list
    e.stopPropagation();
    if (state.visible.length) void stepImage(direction).then(focusSelected);
    return;
  }
  // Enter zooms to the selected images, wherever the focus is, unless it is on
  // something Enter already acts on (a card, a button, a link).
  if (e.key === 'Enter' && state.selection.size && !(e.target instanceof Element && e.target.closest('.card, button, a, [data-action]'))) {
    e.preventDefault();
    zoomToSelected();
    return;
  }
  if (e.key === 'Escape' && state.selection.size) backToImages();
}, { capture: true });

// ---------- map events ----------
// ---------- search ----------
const resetSearch = createSearch($('#search'), {
  filters: () => state.filters,
  openImage: (props) => {
    void select(fromTileProps(props), { zoom: true });
    revealSelected('top');
  },
  goTo: ({ bbox, center, zoom, span }) => {
    stopFinding();
    stopGlobe();
    if (state.selection.size) void select(null);
    if (span && center) {
      const el = map.getContainer();
      zoom = Math.log2(Math.min(el.clientWidth, el.clientHeight) * span / 144);
    }
    if (bbox) map.fitBounds(bbox, { padding: 40, maxZoom: 16, duration: 900 });
    else if (center) map.flyTo({ center, zoom: zoom ?? 12, duration: 900 });
  },
});

// The map's first complete drawing, footprints included.
const firstDrawn = new Promise<void>((resolve) => map.once('load', () => resolve()));
const globeButton = $<HTMLButtonElement>('#return-to-globe');
globeButton.addEventListener('click', returnToGlobe);

view.ready.then(async () => {
  $('#list-head').hidden = false;
  // The search index is 2.9 MB from the footprints' host: fetch it shortly
  // after the map's first tiles (not before: it would hold them up), so a
  // first search doesn't wait for it. (Not on 'idle': the spinning globe
  // never goes idle.)
  void firstDrawn.then(() => setTimeout(() => {
    const start = () => {
      void loadCatalogue().catch(() => undefined);
      // Opened on a link: the notable list ready for Return to globe.
      loadNewest();
    };
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2000 });
    else start();
  }, 1500));
  view.setFilters(state.filters);
  renderFilters();

  let lastZoom = map.getZoom();
  map.on('zoom', () => {
    const z = map.getZoom();
    if (!holdListDuringMove && !finding && z < lastZoom - 0.05 && !state.visible.length && !state.selection.size && !wideningFromEmpty) {
      wideningFromEmpty = true;
      renderSidebar();
    }
    lastZoom = z;
  });
  map.on('moveend', () => {
    wideningFromEmpty = false;
    if (spinning) return; // spin() refreshes on its own schedule
    scheduleRefresh();
  });
  let firstFootprintRefreshDone = false;
  let firstFootprintRefreshPending = false;
  map.on('sourcedata', (e) => {
    if (e.sourceId !== 'footprints') return;
    if (e.isSourceLoaded) footprintsSeen = true;
    if (state.visible.length) firstFootprintRefreshDone = true;
    if (!firstFootprintRefreshDone && e.tile) {
      if (firstFootprintRefreshPending) return;
      firstFootprintRefreshPending = true;
      // The list queries rendered features. Batch incoming tiles into the
      // next map frame, without waiting for the globe's idle refresh timer.
      map.once('render', () => {
        firstFootprintRefreshPending = false;
        if (!state.visible.length) {
          clearTimeout(refreshTimer);
          refreshFromMap();
        }
        firstFootprintRefreshDone = state.visible.length > 0 || map.isSourceLoaded('footprints');
      });
      return;
    }
    if (e.isSourceLoaded && !spinning) scheduleRefresh();
  });

  /** Images under a point in click order: the selected ones first (top of
   * the stack first), then newest. Images whose pixels don't reach the point
   * are left out once their mask is known, so empty corners of rectangles
   * don't count. */
  function imagesAt(e: { point: { x: number; y: number }; lngLat: { lng: number; lat: number } }): Footprint[] {
    const { exact, near } = view.footprintsAt([e.point.x, e.point.y]);
    // A footprint counts if its pixels reach the point (once its mask is
    // known), or if it is a dot within a few pixels.
    const nearIds = new Set(near.map((f) => String(f.properties._id)));
    let here = sortFootprints(dedupe(uniqueFootprints([...exact, ...near]), extentOf).kept);
    // (A source outline is already exact: the point is inside it.)
    here = here.filter((f) => nearIds.has(f.id) || hasOutline(f) || items.hasPixelsAt(f, e.lngLat.lng, e.lngLat.lat) !== false);
    const picked = [...state.selection.keys()].reverse().flatMap((id) => here.filter((f) => f.id === id));
    return [...picked, ...here.filter((f) => !state.selection.has(f.id))];
  }
  /** What a click there would act on. A plain click selects the top image
   * alone (nothing, if it already is). Shift-click adds the top image not
   * yet selected, so repeated shift-clicks work down through a stack; once
   * all of them are, it takes the top one out. */
  function clickTarget(here: Footprint[], add: boolean): Footprint | undefined {
    if (add) return here.find((f) => !state.selection.has(f.id)) ?? here[0];
    const top = here[0];
    return top && !selectionIs(captureOf(top)) ? top : undefined;
  }
  // Shift-drag would draw a zoom box; shift is for adding images here.
  map.boxZoom.disable();
  let pointer: (Parameters<typeof imagesAt>[0] & { shift: boolean }) | null = null;
  function hoverTarget(): void {
    const here = pointer ? imagesAt(pointer) : [];
    map.getCanvas().style.cursor = here.length ? 'pointer' : '';
    // Highlight exactly what a click would act on.
    hovered(clickTarget(here, !!pointer?.shift)?.id ?? null);
  }
  map.on('mousemove', (e) => {
    pointer = { point: e.point, lngLat: e.lngLat, shift: adding(e.originalEvent) };
    hoverTarget();
  });
  map.on('mouseout', () => {
    pointer = null;
    view.setHover(null);
  });
  // Pressing or letting go of shift changes what a click would do.
  for (const type of ['keydown', 'keyup'] as const) {
    window.addEventListener(type, (e) => {
      if (!pointer || !['Shift', 'Meta', 'Control'].includes(e.key)) return;
      pointer.shift = adding(e);
      hoverTarget();
    });
  }
  /** A click picks the image (with its whole capture); shift adds it or
   * takes it out. */
  function pick(f: Footprint, add: boolean): void {
    const done = add ? toggle(f) : select(f);
    void done.then(() => {
      if (state.selection.has(f.id)) cardFor(f.id)?.scrollIntoView({ block: 'nearest' });
      hoverTarget();
    });
  }
  map.on('click', (e) => {
    if (afterLongPress()) return;
    const add = adding(e.originalEvent);
    const f = clickTarget(imagesAt(e), add);
    if (f) pick(f, add);
  });
  // A long press on the map is a shift-click there (see onLongPress).
  onLongPress(map.getCanvasContainer(), (x, y) => {
    const box = map.getCanvasContainer().getBoundingClientRect();
    const point = { x: x - box.left, y: y - box.top };
    const f = clickTarget(imagesAt({ point, lngLat: map.unproject([point.x, point.y]) }), true);
    if (f) pick(f, true);
    return !!f;
  });
  // Double-clicking an image zooms to it, like double-clicking its card
  // (the first click has already selected it). Elsewhere it zooms as usual.
  // With shift, the two clicks have added and removed it: nothing more.
  map.on('dblclick', (e) => {
    if (adding(e.originalEvent)) return e.preventDefault();
    const f = imagesAt(e)[0];
    if (!f) return;
    e.preventDefault();
    // After MapLibre has finished with the event, which would stop a move
    // started inside it.
    setTimeout(() => {
      const fs = captureOf(f);
      if (selectionIs(fs) && fs.every((g) => state.selection.get(g.id)?.bbox)) zoomToSelected();
      else void setSelection(fs, { zoom: true }).then(() => revealSelected());
    });
  });

  await selectFromUrl(params, !params.has('lat'));
  writeUrl(); // drops lat/lon/z from older links
  // No images from the link (none named, or none found): the globe.
  if (!params.has('lat') && !state.selection.size) spin();
  openOnLink();
  if (!spinning) scheduleRefresh();

  // Back and Forward (and hand-edited links) move between selections.
  window.addEventListener('popstate', () => {
    const p = new URLSearchParams(location.hash.slice(1));
    const filters = readFilters(p);
    if (JSON.stringify(filters) !== JSON.stringify(state.filters)) {
      state.filters = filters;
      applyFilters();
    }
    void selectFromUrl(p, true);
  });
});

/** Return to globe: clears the selection, flies out to the whole globe and
 * sets it spinning again. */
function returnToGlobe() {
  void select(null);
  stopFinding();
  stopGlobe();
  resetSearch();
  $('#content').scrollTop = 0;
  const lng = map.getCenter().lng;
  const zoom = globeZoom();
  map.stop();
  // The notable list at once, not after the flight; then held steady while
  // the globe's tiles replace the current view. (If the return is
  // interrupted, the next refresh shows the images in view.)
  loadNewest();
  listIsNewest = true;
  if (newest) showNewest(newest);
  else showLoading(); // shown when it comes (see loadNewest)
  holdListDuringMove = true;
  globeButton.hidden = true;
  map.once('moveend', () => {
    holdListDuringMove = false;
    globeButton.hidden = false;
    // Don't start spinning after an interrupted return.
    if (state.selection.size || Math.abs(map.getZoom() - zoom) > 0.001 ||
        Math.abs(map.getCenter().lat - 5) > 0.001) return;
    // Spinning first, so the list is the newest again (not the images in view).
    spin();
    refreshFromMap();
  });
  map.easeTo({ center: [lng, 5], bearing: 0, pitch: 0, roll: 0, zoom, duration: 1500 });
}

// ---------- globe spin ----------
// A fresh visit (no position in the link) shows the globe turning slowly,
// until the first touch of the map or a selection from the list.
let spinning = false;
function spin(): void {
  loadNewest();
  showGlobeIntro(true);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (spinning) return;
  spinning = true;
  const listeners = new AbortController();
  const DEG_PER_SEC = 4;
  let last = performance.now();
  const zoom = map.getZoom();
  let listFilters = state.filters;
  let animation = 0;
  let listTimer = 0;
  let idleRefresh = 0;
  const frame = (now: number) => {
    if (!spinning) return;
    // Moved by something other than the spin (code, e.g. a host page; user
    // input stops it below): stop, rather than turn a zoomed-in view.
    if (map.getZoom() !== zoom) return stop();
    const c = map.getCenter();
    // Let the globe slow down through a stall instead of jumping to catch up.
    const elapsed = Math.min(now - last, 50);
    map.jumpTo({ center: [c.lng - DEG_PER_SEC * elapsed / 1000, c.lat] });
    last = now;
    animation = requestAnimationFrame(frame);
  };
  const refreshList = () => {
    // Querying footprints and reconciling cards can take more than a frame.
    // Give the browser a chance to paint first, and keep the list steady
    // while someone is reading it.
    const refresh = () => {
      idleRefresh = 0;
      const reading = sidebar.matches(':hover') || sidebar.contains(document.activeElement) || $('#content').scrollTop > 0;
      // Not while someone reads it, unless it isn't the newest list yet.
      if (!reading || !state.visible.length || listFilters !== state.filters || (newest && !listIsNewest && !state.selection.size)) {
        refreshFromMap();
        if (map.isSourceLoaded('footprints')) listFilters = state.filters;
      }
      listTimer = window.setTimeout(refreshList, 2000);
    };
    if ('requestIdleCallback' in window) idleRefresh = requestIdleCallback(refresh, { timeout: 1000 });
    else refresh();
  };
  const stop = () => {
    if (!spinning) return;
    spinning = false;
    cancelAnimationFrame(animation);
    clearTimeout(listTimer);
    if (idleRefresh) cancelIdleCallback(idleRefresh);
    showGlobeIntro(false);
    listeners.abort();
    scheduleRefresh();
  };
  for (const type of ['mousedown', 'touchstart', 'wheel', 'keydown'] as const) map.getCanvasContainer().addEventListener(type, stop, { once: true, passive: true, signal: listeners.signal });
  stopSpin = stop;
  clearTimeout(refreshTimer);
  animation = requestAnimationFrame(frame);
  listTimer = window.setTimeout(refreshList, 120);
}
let stopSpin: () => void = () => undefined;
/** Leaving the globe: the spin stops and its intro fades. */
function stopGlobe(): void {
  stopSpin();
  showGlobeIntro(false);
}

/** On phones the intro sits on the globe (the sidebar has no room for it)
 * while the globe is turning, and fades once you move the map, search or
 * pick an image. On wider screens it stays at the top of the sidebar. */
function showGlobeIntro(on: boolean): void {
  document.body.classList.toggle('on-globe', on);
}
map.on('movestart', (e) => {
  if ('originalEvent' in e && e.originalEvent) showGlobeIntro(false); // moved by hand (also without the spin)
});

/** Select the images a link names (or none), zooming to them if asked. */
async function selectFromUrl(p: URLSearchParams, zoom: boolean): Promise<void> {
  const wanted = p.getAll('item').filter((item) => item.includes('/'));
  const key = (f: Footprint) => `${f.collection}/${f.id}`;
  const current = new Map(selectedImages().map((f) => [key(f), f]));
  if (wanted.join('\n') === [...current.keys()].join('\n')) return;
  if (!wanted.length) return backToImages();
  const found = await Promise.allSettled(wanted.map(async (item) => {
    const [collection, id] = item.split('/');
    const known = current.get(item);
    if (known) return known;
    const info = await (linkedStac.get(item) ?? fetchStac(collection, id));
    linkedStac.delete(item); // once: Back to this link later asks again
    items.rememberBbox(info.footprint, info.bbox);
    return info.footprint;
  }));
  if (new URLSearchParams(location.hash.slice(1)).getAll('item').join('\n') !== wanted.join('\n')) return;
  for (const r of found) if (r.status === 'rejected') console.warn('Could not restore selected item', r.reason);
  const fs = found.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (fs.length) await setSelection(fs, { zoom, history: 'replace' });
}

// Debug handle.
(window as unknown as { oamApp: unknown }).oamApp = { state, view, items };
