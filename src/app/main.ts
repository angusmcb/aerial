import CountryWorker from './country.worker?worker';
import { nearbyZoom } from './nearby';
import 'maplibre-gl/dist/maplibre-gl.css';
import { observeCleanImages } from './edges';
import './app.css';
import type { MapGeoJSONFeature } from 'maplibre-gl';
import { needsZoomHint } from './zoom';
import { createMapView, fitTo } from './mapview';
import {
  DEFAULT_FILTERS,
  PREVIEW_MIN_ZOOM,
  PLATFORMS,
  RESOLUTIONS,
  SOURCES,
  activeFilterCount,
  DATES,
  dedupe,
  fetchStac,
  displaySub,
  displayTitle,
  fmtArea,
  providerLabel,
  fmtBytes,
  fmtDate,
  fmtGsd,
  fromTileProps,
  platformLabel,
  previewUrl,
  sourceLabel,
  tileUrl,
  type Filters,
  type Footprint,
} from './oam';
import * as items from './items';
import { createSearch } from './search';
import { loadCatalogue } from './catalogue';
import { buildingsFor, type Buildings } from './buildings';

type Sort = 'newest' | 'oldest' | 'sharpest' | 'coarsest';
// Cards load their image only when scrolled into view, so a long list is
// cheap; the next page is added as the end of the list comes into view.
const PAGE = 100;
const SHORT_LIST = 5;

interface State {
  filters: Filters;
  sort: Sort;
  zoom: number;
  visible: Footprint[]; // footprints in view, after filters
  hidden: number; // footprints in view the filters hide
  selected: Footprint | null;
  selectedBbox: [number, number, number, number] | null;
  selectedNodata: boolean;
  stack: Footprint[]; // images under the last map click, newest first
  limit: number;
  buildings: Buildings | null; // detected buildings for the selected image
  showBuildings: boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- URL state ----------
const params = new URLSearchParams(location.hash.slice(1));

/** Zoom at which the globe fills about three quarters of the map pane. At
 * zoom z the globe is about 144 * 2^z CSS px across (measured). */
function globeZoom(): number {
  const el = document.getElementById('map');
  const size = el ? Math.min(el.clientWidth, el.clientHeight) : 600;
  return Math.max(0.5, Math.min(3, Math.log2((0.75 * size) / 144)));
}
function readFilters(p: URLSearchParams): State['filters'] {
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
  sort: (params.get('sort') as Sort) ?? 'newest',
  // Links carry the selected image, not a map position: a shared link zooms
  // to the image; with none, start on the whole globe (see spin below).
  // Older links with lat/lon/z still open where they point.
  zoom: params.has('z') ? Number(params.get('z')) : globeZoom(),
  visible: [],
  hidden: 0,
  selected: null,
  selectedBbox: null,
  selectedNodata: true,
  stack: [],
  limit: PAGE,
  buildings: null,
  showBuildings: true,
};

/**
 * The link holds the selected image and the filters, not the map position.
 * Selecting a different image adds a history entry, so Back returns to the
 * previous one; filter and sort changes replace the current entry.
 */
function writeUrl(mode: 'push' | 'replace' = 'replace'): void {
  const p = new URLSearchParams();
  if (state.selected) p.set('item', `${state.selected.collection}/${state.selected.id}`);
  const f = state.filters;
  if (f.source) p.set('source', f.source);
  if (f.platform) p.set('platform', f.platform);
  if (f.date) p.set('date', f.date);
  if (f.resolution !== DEFAULT_FILTERS.resolution) p.set('res', f.resolution || 'any');
  if (state.sort !== 'newest') p.set('sort', state.sort);
  const hash = p.toString() ? `#${p}` : location.pathname + location.search;
  if ((p.toString() ? `#${p}` : '') === location.hash) return;
  if (mode === 'push') history.pushState(null, '', hash);
  else history.replaceState(null, '', hash);
}

// ---------- map ----------
const view = createMapView('map', {
  // Default centre on Somalia, so the globe shows Africa and Asia together.
  center: [Number(params.get('lon') ?? 46), Number(params.get('lat') ?? 5)],
  zoom: state.zoom,
});
const map = view.map;

function uniqueFootprints(features: MapGeoJSONFeature[]): Footprint[] {
  const seen = new Map<string, Footprint>();
  for (const f of features) {
    const id = String(f.properties._id);
    if (!seen.has(id)) seen.set(id, fromTileProps(f.properties));
  }
  return [...seen.values()];
}

function sortFootprints(list: Footprint[], sort: Sort): Footprint[] {
  const g = (f: Footprint) => f.gsd ?? Infinity;
  const cmp: Record<Sort, (a: Footprint, b: Footprint) => number> = {
    newest: (a, b) => b.date.localeCompare(a.date),
    oldest: (a, b) => a.date.localeCompare(b.date),
    sharpest: (a, b) => g(a) - g(b),
    coarsest: (a, b) => g(b) - g(a),
  };
  return [...list].sort(cmp[sort]);
}

// Keep the original list across image switches, including stack navigation.
// Restoring its rows immediately lets the sidebar recover its scroll position
// while MapLibre reloads the tiles for the previous camera.
function captureListView() {
  return {
    camera: {
      center: map.getCenter(), zoom: map.getZoom(),
      bearing: map.getBearing(), pitch: map.getPitch(), roll: map.getRoll(),
    },
    visible: state.visible,
    hidden: state.hidden,
  };
}
let returningToList = false;
let listView: ReturnType<typeof captureListView> | null = null;

function backToImages(): void {
  if (listView) {
    const camera = listView.camera;
    const distance = Math.abs(map.getZoom() - camera.zoom);
    map.stop();
    if (distance > 0.001 || map.getCenter().distanceTo(camera.center) > 0.01 ||
        map.getBearing() !== camera.bearing || map.getPitch() !== camera.pitch || map.getRoll() !== camera.roll) {
      // Keep the saved list in place while intermediate tiles arrive.
      returningToList = true;
      map.once('moveend', () => { returningToList = false; });
      // Interpolate the saved centre directly across the globe projection transition.
      map.easeTo({ ...camera, duration: Math.min(1400, 400 + distance * 85) });
    }
    state.zoom = listView.camera.zoom;
    state.visible = listView.visible;
    state.hidden = listView.hidden;
  }
  void select(null);
}

/** Duplicates found for an image while it was in view; kept after panning
 * away, so the details panel doesn't change with the view. */
const alsoInSeen = new Map<string, Footprint[]>();

let footprintsSeen = false;
/** Zooming out from an empty view: the wider view will likely have images,
 * so the list says "Loading" rather than keep "No imagery" until moveend. */
let wideningFromEmpty = false;

function refreshFromMap(): void {
  if (returningToList) return;
  state.zoom = map.getZoom();
  // Keep the previous list in place while the camera is in flight.
  if (finding && (targetZoom === null || map.isMoving() || !map.isSourceLoaded('footprints'))) return;
  const { shown, total } = view.visibleFootprints();
  const unique = uniqueFootprints(shown);
  const { kept, hidden } = dedupe(unique);
  if (finding) {
    // A user interruption must never trigger another automatic move.
    if (kept.length < 2 && state.zoom > 0.01 && Math.abs(state.zoom - targetZoom!) < 0.01) {
      moveOut(Math.max(0, state.zoom - 2.5));
      return;
    }
    stopFinding();
  }
  state.visible = kept;
  for (const f of kept) if (f.alsoIn) alsoInSeen.set(f.id, f.alsoIn);
  state.hidden = Math.max(0, total - unique.length);
  view.setDuplicates(hidden.map((f) => f.id));
  renderSidebar();
  // Everything in view, list order first: a click anywhere should find its
  // placeholder already cached.
  const sorted = sortFootprints(kept, state.sort);
  if (state.selected) void items.fetchBboxes(sorted.slice(0, PAGE * 2));
  items.prefetch(sorted);
}

let refreshTimer = 0;
const scheduleRefresh = () => {
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(refreshFromMap, 120);
};

// ---------- selection ----------
let stacAbort: AbortController | null = null;
let selectSeq = 0;

/**
 * The list prefetches bbox, nodata type and placeholder for the images in it,
 * so for those this is synchronous apart from a short wait for /info if it
 * hasn't answered yet. Anything still missing arrives later and is applied
 * without restarting the preview.
 */
let shownId: string | null = null; // the selected image whose tiles are on the map
async function select(f: Footprint | null, opts: { stack?: Footprint[]; zoom?: boolean } = {}): Promise<void> {
  stopFinding();
  const token = ++selectSeq;
  stopSpin();
  const changed = (state.selected?.id ?? null) !== (f?.id ?? null);
  const urlMode = changed ? 'push' : 'replace';
  if (opts.stack) state.stack = opts.stack;
  if (!f) state.stack = [];
  if (f && !state.selected) listView = captureListView();
  if (!f) listView = null;
  state.selected = f;
  state.selectedBbox = f ? items.cachedBbox(f) ?? null : null;
  shownId = null;
  // Asked now, in parallel with the rest; drawn once the image is.
  const buildings = f ? buildingsFor(f) : null;
  if (changed) {
    state.buildings = null;
    view.setBuildings(null, false);
    renderBuildingsChip();
  }
  if (!f) {
    view.setSelected(null);
    renderSidebar();
    writeUrl(urlMode);
    return;
  }
  writeUrl(urlMode);
  // Without a prefetched bbox (a shared link, or a click before prefetch got
  // there) wait for STAC too, so the tile source has bounds and doesn't ask
  // for tiles outside the image.
  stacAbort?.abort();
  stacAbort = new AbortController();
  const stac = fetchStac(f.collection, f.id, stacAbort.signal);
  if (!state.selectedBbox) {
    const info = await stac.catch(() => null);
    if (token !== selectSeq) return;
    if (info) {
      items.rememberBbox(f, info.bbox);
      state.selectedBbox = info.bbox;
    }
  }
  const nodata = await items.nodataFor(f);
  if (token !== selectSeq) return;
  state.selectedNodata = nodata;
  view.setSelected(f, { bbox: state.selectedBbox ?? undefined, nodata });
  shownId = f.id;
  void buildings!.then((b) => {
    if (token !== selectSeq) return;
    state.buildings = b;
    view.setBuildings(b?.pmtiles ?? null, state.showBuildings);
    renderBuildingsChip();
  });
  preloadNeighbours(f);
  renderSidebar();
  if (opts.zoom && state.selectedBbox) fitTo(map, state.selectedBbox, 17);

  // Full STAC item: sensor and size details, and the bbox if it wasn't prefetched.
  try {
    const info = await stac;
    if (token !== selectSeq) return;
    items.rememberBbox(f, info.bbox);
    const hadBbox = !!state.selectedBbox;
    state.selected = { ...info.footprint, ...f, sensor: f.sensor || info.footprint.sensor, fileSize: f.fileSize ?? info.footprint.fileSize };
    state.selectedBbox = info.bbox;
    if (!hadBbox) {
      view.setPlaceholder(state.selected, info.bbox, nodata);
      if (opts.zoom) fitTo(map, info.bbox, 17);
    }
    renderSidebar();
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    console.warn(err);
    if (token !== selectSeq || !state.selected) return;
    state.selected = { ...state.selected, uploaded: state.selected.uploaded ?? '' }; // show '–', not a blank
    renderSidebar();
  }
}

/** The images either side in the stack: their preview (panel and map
 * placeholder) first in the prefetch queue, and their tiles for this view
 * in the browser cache, so ‹ and › switch without waiting. */
function preloadNeighbours(f: Footprint): void {
  const i = state.stack.findIndex((s) => s.id === f.id);
  if (i < 0) return;
  const around = [state.stack[i + 1], state.stack[i - 1]].filter((s): s is Footprint => !!s);
  items.prefetchFirst([f, ...around]); // f too: a linked image may not be in the list yet
  for (const s of around) {
    void items.nodataFor(s, 15_000).then((nodata) => view.warmTiles(s, items.cachedBbox(s), nodata));
  }
}

function stepStack(delta: number): void {
  if (!state.selected || state.stack.length < 2) return;
  const i = state.stack.findIndex((f) => f.id === state.selected!.id);
  const next = state.stack[i + delta];
  if (next) select(next); // no wrapping past either end
}

// ---------- late render changes ----------
// A 16-bit image's stretch can arrive after its card (or the map preview) was
// drawn without it; redraw those.
items.onRenderChange((f) => {
  const el = cardCache.get(f.id);
  const img = el?.querySelector('img');
  if (el && img) {
    img.removeAttribute('src');
    img.dataset.cleanSrc = items.cardThumbUrl(f);
    observeCleanImages(el);
  }
  // Only once its tiles are on the map: a select still in progress picks the
  // stretch up itself, and restarting it would cancel its zoom.
  if (state.selected?.id === f.id && shownId === f.id) void select(state.selected, { stack: state.stack, zoom: false });
});

// ---------- broken files ----------
items.onProblem((f) => {
  const el = cardCache.get(f.id);
  if (el) {
    el.querySelector('.chip.problem')?.remove();
    el.querySelector('.chips')?.insertAdjacentHTML('beforeend', problemChip(f));
  }
  if (state.selected?.id === f.id) renderSidebar();
});

const PROBLEM_TEXT: Record<items.Problem, { chip: string; note: string }> = {
  empty: { chip: 'No data', note: 'This image has no visible pixels: the file appears to be empty.' },
  unreadable: { chip: 'Unreadable', note: 'This image can’t be displayed: the file appears to be damaged and the tile server can’t read it.' },
  unreachable: { chip: 'Unavailable', note: 'This image can’t be displayed: the server holding the file refuses to share it with the tile server.' },
};
function problemChip(f: Footprint): string {
  const p = items.problemOf(f);
  return p ? `<span class="chip problem">${PROBLEM_TEXT[p].chip}</span>` : '';
}

// ---------- true outlines ----------
items.onShape((f, g) => {
  view.addShape(f, g);
  if (state.selected?.id === f.id) renderSidebar(); // its area is now measured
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
  // The phone layout's toggle (app.css) says how many filters are on.
  const n = activeFilterCount(f);
  $('#filters-toggle').textContent = n ? `Filters (${n})` : 'Filters';
  document
    .querySelectorAll<HTMLSelectElement>('#filters select')
    .forEach((s) => s.classList.toggle('active', s.value !== DEFAULT_FILTERS[s.dataset.filter as keyof typeof DEFAULT_FILTERS]));
}

function card(f: Footprint): string {
  const thumb = `<img data-clean-src="${esc(items.cardThumbUrl(f))}" alt="" decoding="async" />`;
  return `<li class="card" data-id="${esc(f.id)}" tabindex="0">
    ${thumb}
    <div class="meta">
      <div class="title" title="${esc(f.title)}">${esc(displayTitle(f))}</div>
      <div class="sub">${esc(displaySub(f)) || '&nbsp;'}</div>
      <div class="chips"><span class="chip gsd">${fmtGsd(f.gsd)}</span><span class="chip">${platformLabel(f.platform)}</span>${
        f.collection !== 'openaerialmap' ? `<span class="chip">${esc(sourceLabel(f.collection))}</span>` : ''
      }${problemChip(f)}</div>
    </div></li>`;
}

/** While footprint tiles for this view are still loading (first visit, or a
 * fast zoom out to tiles not fetched yet), "no imagery" would be wrong; the
 * 'sourcedata' handler refreshes once they're in. */
const listLoading = () => !finding && !state.visible.length && (!footprintsSeen || wideningFromEmpty || !map.isSourceLoaded('footprints'));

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
  stopSpin();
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
  const limit = map.getZoom() < 0.01;
  const nearby = state.visible.length <= 1;
  const key = JSON.stringify([limit, finding, nearby]);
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
    ${!nearby ? '' : limit ? '<p>Rotate the globe to explore another area.</p>' :
      `<button class="link nearby" data-action="nearby">
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
          <circle cx="8" cy="8" r="5.8"/><path d="M12.5 12.5 18 18M5.5 8h5"/>
        </svg>Find nearby imagery</button>`}
    <button class="link nearby" data-action="globe">
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <circle cx="10" cy="10" r="8"/><ellipse cx="10" cy="10" rx="3.6" ry="8"/><path d="M2 10h16"/>
      </svg>Return to globe</button>`;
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

// Load boundaries only when the first list card has coordinates. The map
// can keep drawing while the worker decodes and indexes the atlas.
let countryWorker: Worker | undefined;
function updateCountry(f: Footprint): void {
  const el = cardCache.get(f.id);
  const bounds = items.cachedBbox(f);
  if (!el || !bounds || el.dataset.countryRequested) return;
  if (!countryWorker) {
    countryWorker = new CountryWorker();
    countryWorker.onmessage = ({ data }) => showCountry(data.id, data.name);
  }
  el.dataset.countryRequested = 'true';
  countryWorker.postMessage({ id: f.id, bounds });
}

function showCountry(id: string, name: string): void {
  const el = cardCache.get(id);
  if (!el || el.querySelector('.country')) return;
  const pill = document.createElement('span');
  pill.className = 'chip country';
  pill.title = 'Approximate country at the image centre, including nearby coastal waters';
  pill.textContent = name;
  el.querySelector('.chips')?.append(pill);
}
items.onBbox(updateCountry);

function cardElement(f: Footprint): HTMLLIElement {
  let el = cardCache.get(f.id);
  if (!el) {
    const tpl = document.createElement('template');
    tpl.innerHTML = card(f).trim();
    el = tpl.content.firstElementChild as HTMLLIElement;
    cardCache.set(f.id, el);
    updateCountry(f);
    observeCleanImages(el);
  }
  return el;
}

// Adds the next page once the end of the list is near (the button stays for
// keyboard users and in case the observer doesn't fire).
const moreObserver = new IntersectionObserver(
  (entries) => {
    if (!entries.some((e) => e.isIntersecting) || state.selected) return;
    state.limit += PAGE;
    renderSidebar();
  },
  { root: document.getElementById('content'), rootMargin: '400px' },
);

function reconcileList(content: HTMLElement): void {
  let ul = content.querySelector<HTMLUListElement>(':scope > ul.cards');
  if (!ul) {
    content.innerHTML = '<ul class="cards"></ul><div class="more-slot"></div>';
    ul = content.querySelector<HTMLUListElement>(':scope > ul.cards')!;
  }
  const list = sortFootprints(state.visible, state.sort);
  const shown = list.slice(0, state.limit);
  void items.fetchBboxes(list.slice(0, Math.max(state.limit, PAGE * 2)));
  shown.forEach((f, i) => {
    const el = cardElement(f);
    if (ul.children[i] !== el) ul.insertBefore(el, ul.children[i] ?? null);
  });
  while (ul.children.length > shown.length) ul.lastElementChild!.remove();
  const rest = list.length - state.limit;
  const slot = content.querySelector<HTMLElement>('.more-slot')!;
  slot.innerHTML = rest > 0 ? `<button class="more" data-action="more">Show ${Math.min(PAGE, rest)} more</button>` : '';
  moreObserver.disconnect();
  if (rest > 0) moreObserver.observe(slot);
  if (cardCache.size > 600) {
    const keep = new Set(list.map((f) => f.id));
    for (const id of cardCache.keys()) if (!keep.has(id)) cardCache.delete(id);
  }
}

function areaRow(f: Footprint): string {
  const a = items.areaOf(f);
  if (!a) return '';
  return a.measured ? fmtArea(a.m2) : `${fmtArea(a.m2)} <span class="muted">(bounding box)</span>`;
}

// ---------- detected buildings: a chip on the map ----------
// Shown only for images that have buildings (few, so far). It is the layer's
// key (magenta swatch, count) and its switch, next to what it controls.
const BUILDINGS_MIN_ZOOM = 12; // the archives start at z12
const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7c2 0 3.8.7 5.3 1.7M22 12s-3.6 7-10 7c-2 0-3.8-.7-5.3-1.7"/><path d="M3 3l18 18"/></svg>';
function renderBuildingsChip(): void {
  const chip = $<HTMLButtonElement>('#buildings-chip');
  const b = state.selected ? state.buildings : null;
  chip.hidden = !b;
  if (!b) return;
  const on = state.showBuildings;
  const count = b.count != null ? `${b.count.toLocaleString()} building${b.count === 1 ? '' : 's'}` : 'Buildings';
  const hint = on && map.getZoom() < BUILDINGS_MIN_ZOOM ? '<span class="hint">zoom in to see</span>' : '';
  const html = `<span class="swatch"></span><span>${count}</span>${hint}${on ? EYE : EYE_OFF}`;
  if (chip.innerHTML !== html) chip.innerHTML = html;
  chip.classList.toggle('off', !on);
  chip.setAttribute('aria-pressed', String(on));
  chip.title = on ? 'Hide detected buildings' : 'Show detected buildings';
}


function renderDetails(f: Footprint): string {
  const i = state.stack.findIndex((s) => s.id === f.id);
  const stackNav =
    state.stack.length > 1 && i >= 0
      ? `<div class="stack"><button data-action="prev" title="Previous image here ([)" ${i === 0 ? 'disabled' : ''}>‹</button>
         <span>Image ${i + 1} of ${state.stack.length} at this point</span>
         <button data-action="next" title="Next image here (])" ${i === state.stack.length - 1 ? 'disabled' : ''}>›</button></div>`
      : '';
  // Same URL as the map placeholder, so it is fetched once.
  const thumb = `<img class="big" data-clean-src="${esc(previewUrl(f, 512, true, state.selectedNodata))}" alt="" />`;
  const row = (k: string, v: string) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  // Rows filled in by the STAC item keep their place while it loads, so
  // nothing below them moves when it arrives.
  const stacKnown = f.uploaded !== undefined;
  const later = (k: string, v: string) => `<dt>${k}</dt><dd>${v || (stacKnown ? '–' : '&nbsp;')}</dd>`;
  return `<div class="details">
    <button class="link back" data-action="back">← All images in view</button>
    ${stackNav}
    ${thumb}
    <h2 title="${esc(f.title)}">${esc(displayTitle(f))}</h2>
    ${items.problemOf(f) ? `<p class="problem-note">${PROBLEM_TEXT[items.problemOf(f)!].note}</p>` : ''}
    <button class="link zoom-image" data-action="zoom">Zoom to image</button>
    <dl>
      ${row('Captured', fmtDate(f.date))}
      ${later('Uploaded', f.uploaded ? fmtDate(f.uploaded) : '')}
      ${row('Provider', esc(providerLabel(f)))}
      ${later('Area', areaRow(f))}
      ${row('Resolution', fmtGsd(f.gsd))}
      ${row('Platform', platformLabel(f.platform))}
      ${later('Sensor', esc(f.sensor))}
      ${row('Source', esc(sourceLabel(f.collection)))}
      ${row('License', esc(f.license))}
      ${later('File', [fmtBytes(f.fileSize), f.cogUrl ? `<a href="${esc(f.cogUrl)}" download>Download GeoTIFF</a>` : ''].filter(Boolean).join(' · '))}
      ${row('Tiles', '<button class="link" data-action="copy-tms">Copy TMS URL</button>')}
      ${row('Edit in OSM', '<button class="link" data-action="open-id">iD</button> · <button class="link" data-action="open-josm">JOSM</button>')}
      ${row('Share', '<button class="link" data-action="copy-link">Copy link</button>')}
      ${displayTitle(f) !== f.title ? row('Original title', esc(f.title)) : ''}
      ${row('Item ID', `<code>${esc(f.id)}</code>`)}
      ${(f.alsoIn ?? alsoInSeen.get(f.id) ?? [])
        .map((d) => row('Also in', `${esc(sourceLabel(d.collection))} · ${fmtBytes(d.fileSize)}${d.cogUrl ? ` · <a href="${esc(d.cogUrl)}" download>Download</a>` : ''}`))
        .join('')}
    </dl>
    <div id="toast" role="status"></div>
  </div>`;
}

let lastDetails = '';
// Whose details the sidebar shows (null: the list), and how far the list
// was scrolled when it was left: an image's details open at their top, and
// going back returns to the same place in the list.
let panelFor: string | null = null;
let listScroll = 0;

function updateZoomHint(): void {
  if (!state.selectedBbox) return;
  const button = document.querySelector('.zoom-image');
  if (!button) return;
  const [w, s, e, n] = state.selectedBbox;
  const corners = [map.project([w, s]), map.project([w, n]), map.project([e, s]), map.project([e, n])];
  const { clientWidth, clientHeight } = map.getContainer();
  button.classList.toggle('emphasized', needsZoomHint(corners, clientWidth, clientHeight));
}

function renderSidebar(): void {
  const head = $('#list-head');
  document.body.classList.toggle('has-details', !!state.selected);
  if (state.selected) {
    head.hidden = true;
    const html = renderDetails(state.selected);
    const content = $('#content');
    // Panning re-runs this constantly; leave the panel alone unless it changed.
    if (html === lastDetails && content.querySelector('.details')) return;
    lastDetails = html;
    if (panelFor === null) listScroll = content.scrollTop; // before the details replace the list
    // Keep the same preview <img> across a re-render (e.g. the stack counter
    // changed), so it doesn't blank and reload.
    const oldImg = content.querySelector<HTMLImageElement>('img.big');
    content.innerHTML = html;
    updateZoomHint();
    const newImg = content.querySelector<HTMLImageElement>('img.big');
    if (oldImg && newImg && oldImg.dataset.cleanSrc === newImg.dataset.cleanSrc && oldImg.src) newImg.replaceWith(oldImg);
    observeCleanImages(content);
    if (panelFor !== state.selected.id) {
      content.scrollTop = 0;
      panelFor = state.selected.id;
    }
    return;
  }
  lastDetails = '';
  head.hidden = listLoading();
  $('#sort').hidden = state.visible.length < 2;
  const count = state.visible.length;
  const hidden = state.hidden && count < 2 ? ` · ${state.hidden.toLocaleString()} filtered out` : '';
  const label = count ? `${count.toLocaleString()} image${count === 1 ? '' : 's'} in view` :
    state.hidden ? 'No matching imagery' : 'No imagery in view';
  $('#count').textContent = label + hidden;
  $<HTMLSelectElement>('#sort').value = state.sort;
  const content = $('#content');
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
  if (panelFor !== null) {
    content.scrollTop = listScroll;
    panelFor = null;
  }
}

function toast(msg: string): void {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 1800);
}

// ---------- actions ----------
async function onAction(action: string): Promise<void> {
  const f = state.selected;
  switch (action) {
    case 'globe':
      returnToGlobe();
      return;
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
    case 'back':
      backToImages();
      return;
    case 'prev':
      stepStack(-1);
      return;
    case 'next':
      stepStack(1);
      return;
  }
  if (!f) return;
  switch (action) {
    case 'zoom':
      if (state.selectedBbox) fitTo(map, state.selectedBbox, 17);
      break;
    case 'copy-tms':
      await navigator.clipboard.writeText(tileUrl(f, state.selectedNodata));
      toast('TMS URL copied');
      break;
    case 'copy-link':
      await navigator.clipboard.writeText(location.href);
      toast('Link copied');
      break;
    case 'open-id': {
      const c = map.getCenter();
      const z = Math.max(16, Math.round(map.getZoom()));
      const bg = encodeURIComponent(`custom:${tileUrl(f, state.selectedNodata)}`);
      window.open(`https://www.openstreetmap.org/edit?editor=id#background=${bg}&map=${z}/${c.lat.toFixed(5)}/${c.lng.toFixed(5)}`, '_blank', 'noopener');
      break;
    }
    case 'open-josm': {
      const url = `http://127.0.0.1:8111/imagery?title=${encodeURIComponent(`OAM: ${f.title}`)}&type=tms&url=${encodeURIComponent(tileUrl(f, state.selectedNodata))}`;
      try {
        await fetch(url);
        toast('Sent to JOSM');
      } catch {
        toast('JOSM remote control not reachable');
      }
      break;
    }
  }
}

function applyFilters(): void {
  stopFinding();
  state.limit = PAGE;
  view.setFilters(state.filters);
  renderFilters();
  writeUrl();
  // Layer filters apply on the next render; query after it.
  map.once('idle', refreshFromMap);
  map.triggerRepaint();
}

function openCard(f: Footprint) {
  void select(f, { stack: [], zoom: map.getZoom() < PREVIEW_MIN_ZOOM });
}

const sidebar = $('#sidebar');
sidebar.addEventListener('click', (e) => {
  const el = e.target as HTMLElement;
  const action = el.closest<HTMLElement>('[data-action]')?.dataset.action;
  if (action) return void onAction(action);
  const id = el.closest<HTMLElement>('.card')?.dataset.id;
  const f = id && state.visible.find((v) => v.id === id);
  if (f) openCard(f);
});
sidebar.addEventListener('keydown', (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>('.card')?.dataset.id;
  const f = id && state.visible.find((v) => v.id === id);
  if (f && e.key === 'Enter') openCard(f);
});
sidebar.addEventListener('mouseover', (e) => view.setHover((e.target as HTMLElement).closest<HTMLElement>('.card')?.dataset.id ?? null));
sidebar.addEventListener('mouseleave', () => view.setHover(null));
$('#buildings-chip').addEventListener('click', () => {
  state.showBuildings = !state.showBuildings;
  view.setBuildings(state.buildings?.pmtiles ?? null, state.showBuildings);
  renderBuildingsChip();
});
$('#filters-toggle').addEventListener('click', () => {
  const open = document.body.classList.toggle('show-filters');
  $('#filters-toggle').setAttribute('aria-expanded', String(open));
});
sidebar.addEventListener('change', (e) => {
  const el = e.target as HTMLSelectElement;
  if (el.dataset.filter) {
    state.filters = { ...state.filters, [el.dataset.filter]: el.value };
    applyFilters();
  } else if (el.id === 'sort') {
    state.sort = el.value as Sort;
    state.limit = PAGE;
    writeUrl();
    renderSidebar();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLElement && e.target.matches('input, select, textarea')) return;
  if (e.key === '[') stepStack(-1);
  if (e.key === ']') stepStack(1);
  if (e.key === 'Escape' && state.selected) backToImages();
});

// ---------- map events ----------
// ---------- search ----------
const resetSearch = createSearch($('#search'), {
  filters: () => state.filters,
  openImage: (props) => {
    void select(fromTileProps(props), { stack: [], zoom: true });
  },
  goTo: ({ bbox, center, zoom, span }) => {
    stopFinding();
    stopSpin();
    if (state.selected) void select(null);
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

view.ready.then(async () => {
  // The search index is 2.9 MB from the footprints' host: fetch it shortly
  // after the map's first tiles (not before: it would hold them up), so a
  // first search doesn't wait for it. (Not on 'idle': the spinning globe
  // never goes idle.)
  void firstDrawn.then(() => setTimeout(() => {
    const start = () => void loadCatalogue().catch(() => undefined);
    if ('requestIdleCallback' in window) requestIdleCallback(start, { timeout: 2000 });
    else start();
  }, 1500));
  view.setFilters(state.filters);
  renderFilters();

  let lastZoom = map.getZoom();
  map.on('zoom', () => {
    const z = map.getZoom();
    if (!finding && z < lastZoom - 0.05 && !state.visible.length && !state.selected && !wideningFromEmpty) {
      wideningFromEmpty = true;
      renderSidebar();
    }
    lastZoom = z;
  });
  map.on('moveend', updateZoomHint);
  map.on('resize', updateZoomHint);
  map.on('zoomend', renderBuildingsChip); // the "zoom in" hint
  map.on('moveend', () => {
    wideningFromEmpty = false;
    if (spinning) return; // spin() refreshes on its own schedule
    scheduleRefresh();
    if (state.selected) preloadNeighbours(state.selected); // tiles for the new view
  });
  map.on('sourcedata', (e) => {
    if (e.sourceId === 'footprints' && e.isSourceLoaded) {
      footprintsSeen = true;
      scheduleRefresh();
    }
  });

  /** Images under a point in click order: the selected one first if there,
   * then newest. Images whose pixels don't reach the point are left out once
   * their mask is known, so empty corners of rectangles don't count. */
  function imagesAt(e: { point: { x: number; y: number }; lngLat: { lng: number; lat: number } }): Footprint[] {
    const { exact, near } = view.footprintsAt([e.point.x, e.point.y]);
    // A footprint counts if its pixels reach the point (once its mask is
    // known), or if it is a dot within a few pixels.
    const nearIds = new Set(near.map((f) => String(f.properties._id)));
    let here = sortFootprints(dedupe(uniqueFootprints([...exact, ...near])).kept, 'newest');
    here = here.filter((f) => nearIds.has(f.id) || items.hasPixelsAt(f, e.lngLat.lng, e.lngLat.lat) !== false);
    const sel = here.findIndex((f) => f.id === state.selected?.id);
    if (sel > 0) here.unshift(...here.splice(sel, 1));
    return here;
  }
  map.on('mousemove', (e) => {
    const here = imagesAt(e);
    map.getCanvas().style.cursor = here.length ? 'pointer' : '';
    // Highlight exactly what a click would select.
    view.setHover(here.length && here[0].id !== state.selected?.id ? here[0].id : null);
  });
  map.on('mouseout', () => view.setHover(null));
  map.on('click', (e) => {
    const here = imagesAt(e);
    if (!here.length) return;
    if (here[0].id === state.selected?.id) {
      state.stack = here;
      renderSidebar();
    } else select(here[0], { stack: here });
  });

  await selectFromUrl(params, !params.has('lat'));
  writeUrl(); // drops lat/lon/z from older links
  scheduleRefresh();
  if (!params.has('lat') && !params.has('item')) spin();

  // Back and Forward (and hand-edited links) move between selections.
  window.addEventListener('popstate', () => {
    const p = new URLSearchParams(location.hash.slice(1));
    const filters = readFilters(p);
    if (JSON.stringify(filters) !== JSON.stringify(state.filters)) {
      state.filters = filters;
      applyFilters();
    }
    const sort = (p.get('sort') as Sort) ?? 'newest';
    if (sort !== state.sort) {
      state.sort = sort;
      ($('#sort') as HTMLSelectElement).value = sort;
      renderSidebar();
    }
    void selectFromUrl(p, true);
  });
});

function returnToGlobe() {
  stopFinding();
  stopSpin();
  resetSearch();
  $('#content').scrollTop = 0;
  const lng = map.getCenter().lng;
  const zoom = globeZoom();
  map.stop();
  map.once('moveend', () => {
    // Don't start spinning after an interrupted return.
    if (state.selected || Math.abs(map.getZoom() - zoom) > 0.001 ||
        Math.abs(map.getCenter().lat - 5) > 0.001) return;
    refreshFromMap();
    spin();
  });
  map.easeTo({ center: [lng, 5], bearing: 0, pitch: 0, zoom, duration: 1500 });
}

// ---------- globe spin ----------
// A fresh visit (no position in the link) shows the globe turning slowly,
// until the first touch of the map or a selection from the list.
let spinning = false;
function spin(): void {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (spinning) return;
  spinning = true;
  const listeners = new AbortController();
  const DEG_PER_SEC = 4;
  let last = performance.now();
  let lastRefresh = 0;
  const zoom = map.getZoom();
  const frame = (now: number) => {
    if (!spinning) return;
    // Moved by something other than the spin (code, e.g. a host page; user
    // input stops it below): stop, rather than turn a zoomed-in view.
    if (map.getZoom() !== zoom) return stop();
    const c = map.getCenter();
    map.jumpTo({ center: [c.lng - (DEG_PER_SEC * (now - last)) / 1000, c.lat] });
    last = now;
    // The list follows the side of the globe in view, without rebuilding it
    // every frame, and not while someone is reading it.
    const reading = sidebar.matches(':hover') || $('#content').scrollTop > 0;
    if (now - lastRefresh > 2000 && !reading) {
      lastRefresh = now;
      refreshFromMap();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  const stop = () => {
    if (!spinning) return;
    spinning = false;
    listeners.abort();
    scheduleRefresh();
  };
  for (const type of ['mousedown', 'touchstart', 'wheel', 'keydown'] as const) map.getCanvasContainer().addEventListener(type, stop, { once: true, passive: true, signal: listeners.signal });
  stopSpin = stop;
}
let stopSpin: () => void = () => undefined;

/** Select the image a link names (or none), zooming to it if asked. */
async function selectFromUrl(p: URLSearchParams, zoom: boolean): Promise<void> {
  const item = p.get('item');
  const current = state.selected ? `${state.selected.collection}/${state.selected.id}` : null;
  if (item === current) return;
  if (!item || !item.includes('/')) return backToImages();
  const [collection, id] = item.split('/');
  try {
    const info = await fetchStac(collection, id);
    if (new URLSearchParams(location.hash.slice(1)).get('item') !== item) return;
    await select(info.footprint, { zoom });
  } catch (err) {
    console.warn('Could not restore selected item', err);
  }
}

// Debug handle.
(window as unknown as { oamApp: unknown }).oamApp = { state, view, items };
