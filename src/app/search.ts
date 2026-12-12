// The search box: images from the catalogue index (title, provider, Vantor
// event, item ID; within the current filters) and places from Photon, OSM's
// geocoder. Choosing an image opens it and a place flies there. It never
// filters the map: one box doing both kept a filter alive that the box no
// longer showed.
import { loadCatalogue, type Entry } from './catalogue';
import { displaySub, displayTitle, fromTileProps, haystackHas, matchesFilters, searchWords, type Filters } from './oam';

type Bbox = [number, number, number, number];

export interface SearchHooks {
  filters(): Filters;
  openImage(props: Record<string, unknown>): void;
  goTo(target: { bbox?: Bbox; center?: [number, number]; zoom?: number }): void;
}

interface Place {
  name: string;
  /** For Enter: 0 country, 1 region, 2 settlement; undefined for anything
   * else (rivers, buildings), which Enter never jumps to. */
  rank?: number;
  context: string;
  center: [number, number];
  bbox?: Bbox;
  zoom: number;
}

type Row =
  | { kind: 'image'; entry: Entry }
  | { kind: 'place'; place: Place };

const MAX_IMAGES = 6;
/** Lower case without accents, so "republique" finds "République". */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Every typed word starts a word of the place name. */
const nameHas = (name: string, q: string) => {
  const hay = ` ${fold(name).replace(/[^\p{L}\p{N}]+/gu, ' ')}`;
  return searchWords(fold(q)).every((w) => haystackHas(hay, w));
};
const PHOTON = 'https://photon.komoot.io/api/';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function createSearch(root: HTMLElement, hooks: SearchHooks): void {
  root.innerHTML = `
    <div class="search-box">
      <input type="search" id="search-input" placeholder="Search places or images" autocomplete="off" spellcheck="false"
        role="combobox" aria-expanded="false" aria-controls="search-results" aria-label="Search places or images" />
      <button class="search-clear" type="button" aria-label="Clear search" hidden>×</button>
    </div>
    <div id="search-results" class="search-results" role="listbox" hidden></div>`;
  const input = root.querySelector<HTMLInputElement>('input')!;
  const clear = root.querySelector<HTMLButtonElement>('.search-clear')!;
  const panel = root.querySelector<HTMLDivElement>('.search-results')!;

  let rows: Row[] = [];
  let active = -1;
  let images: { rows: Row[]; loading: boolean } = { rows: [], loading: false };
  let places: { rows: Row[]; loading: boolean } = { rows: [], loading: false };
  let seq = 0;
  let placeAbort: AbortController | null = null;
  let placeTimer = 0;
  /** Enter pressed while places were still loading: act when they arrive. */
  let enterPending = false;

  function close(): void {
    panel.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  }

  function render(): void {
    const q = input.value.trim();
    clear.hidden = !input.value;
    if (!q) return close();
    rows = [...images.rows, ...places.rows];
    const parts: string[] = [];
    const rowHtml = (r: Row, i: number): string => {
      const cls = `search-row${i === active ? ' active' : ''}`;
      if (r.kind === 'image') {
        const f = fromTileProps(r.entry.props);
        const sub = displaySub(f);
        return `<div class="${cls}" role="option" data-i="${i}"><span class="search-main">${esc(displayTitle(f))}</span><span class="search-sub">${esc(sub)}</span></div>`;
      }
      const p = r.place;
      return `<div class="${cls}" role="option" data-i="${i}"><span class="search-main">${esc(p.name)}</span><span class="search-sub">${esc(p.context)}</span></div>`;
    };
    let i = 0;
    parts.push('<div class="search-group">Images</div>');
    if (images.rows.length) for (const r of images.rows) parts.push(rowHtml(r, i++));
    else parts.push(`<div class="search-empty">${images.loading ? 'Loading the catalogue…' : 'No matching images'}</div>`);
    parts.push('<div class="search-group">Places</div>');
    if (places.rows.length) for (const r of places.rows) parts.push(rowHtml(r, i++));
    else parts.push(`<div class="search-empty">${places.loading ? 'Searching…' : q.length < 3 ? 'Type a few more letters' : 'No places found'}</div>`);
    panel.innerHTML = parts.join('');
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  async function searchImages(q: string, token: number): Promise<void> {
    images = { rows: images.rows, loading: true };
    render();
    let entries: Entry[];
    try {
      entries = await loadCatalogue();
    } catch {
      entries = [];
    }
    if (token !== seq) return;
    const words = searchWords(q);
    const f = hooks.filters();
    const hits = entries.filter((e) => words.every((w) => haystackHas(e.haystack, w)) && matchesFilters(e.props, f));
    // Whole-word title matches first, then newest.
    const score = (e: Entry) => {
      const title = String(e.props.title ?? '').toLowerCase();
      return words.filter((w) => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(title)).length;
    };
    hits.sort((a, b) => score(b) - score(a) || String(b.props.acquisition_end ?? '').localeCompare(String(a.props.acquisition_end ?? '')));
    const out: Row[] = [];
    for (const e of hits.slice(0, MAX_IMAGES)) out.push({ kind: 'image', entry: e });
    images = { rows: out, loading: false };
    render();
  }

  function searchPlaces(q: string, token: number): void {
    clearTimeout(placeTimer);
    placeAbort?.abort();
    const country: string | undefined = COUNTRY_ABBREVIATIONS[q.toUpperCase().replace(/\s+/g, '')];
    if (q.length < 3 && !country) {
      places = { rows: [], loading: false };
      return;
    }
    places = { rows: places.rows, loading: true };
    // Wait for a pause in typing: Photon is a shared free service.
    placeTimer = window.setTimeout(async () => {
      placeAbort = new AbortController();
      const signal = placeAbort.signal;
      const ask = async (text: string, extra = '', limit = 5): Promise<Place[]> => {
        const r = await fetch(`${PHOTON}?q=${encodeURIComponent(text)}&limit=${limit}${extra}`, { signal });
        return ((await r.json()).features ?? []).map(toPlace);
      };
      try {
        // Countries first: Photon ranks "Congo" the river above the
        // countries, and doesn't know abbreviations ("DRC" finds a town in
        // Brazil), so ask for a country separately; a country it finds for
        // the text counts only if its name has the typed words.
        const [first, rest] = await Promise.all([
          ask(country ?? q, '&osm_tag=place:country', 1),
          q.length >= 3 ? ask(q) : Promise.resolve([]),
        ]);
        if (token !== seq) return;
        if (!country) first.splice(0, first.length, ...first.filter((p) => nameHas(p.name, q)));
        const seen = new Set<string>();
        const merged = [...first, ...rest].filter((p) => {
          const k = `${p.name}|${p.context}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        places = { rows: merged.slice(0, 5).map((place) => ({ kind: 'place', place })), loading: false };
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        places = { rows: [], loading: false };
      }
      render();
      if (enterPending) enter();
    }, 350);
  }

  /**
   * Enter with no row chosen: a country named by the text ("Kenya", "DRC";
   * Photon may list a river or village of that name first), else the top
   * suggestion. Waits for the place results if they are still loading.
   */
  function enter(): void {
    if (!input.value.trim()) return;
    if (places.loading) {
      enterPending = true;
      return;
    }
    enterPending = false;
    const q = input.value.trim();
    const abbreviation = !!COUNTRY_ABBREVIATIONS[q.toUpperCase().replace(/\s+/g, '')];
    const country = places.rows.find((r) => r.kind === 'place' && r.place.rank === 0 && (abbreviation || nameHas(r.place.name, q)));
    pick(country ?? rows[0]);
  }

  /** Search only finds things: choosing one opens the image or flies to the
   * place, and the box keeps its name. Nothing is filtered. */
  function pick(r: Row | undefined): void {
    enterPending = false;
    if (!r) return;
    if (r.kind === 'image') {
      hooks.openImage(r.entry.props);
      input.value = displayTitle(fromTileProps(r.entry.props));
    } else {
      hooks.goTo(r.place.bbox ? { bbox: r.place.bbox } : { center: r.place.center, zoom: r.place.zoom });
      input.value = r.place.name;
    }
    clear.hidden = false;
    input.blur();
    close();
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    const token = ++seq;
    active = -1;
    if (!q) {
      images = { rows: [], loading: false };
      places = { rows: [], loading: false };
      clearTimeout(placeTimer);
      placeAbort?.abort();
      render();
      return;
    }
    enterPending = false;
    void searchImages(q, token);
    searchPlaces(q, token);
    render();
  });
  input.addEventListener('focus', () => {
    void loadCatalogue().catch(() => undefined); // start loading early
    if (input.value.trim() && rows.length) render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!rows.length) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + rows.length + 1) % (rows.length + 1);
      if (active === rows.length) active = -1;
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0) return pick(rows[active]);
      enter();
    } else if (e.key === 'Escape') {
      close();
      input.blur();
    }
  });
  // mousedown, not click: it fires before the input's blur closes the panel.
  panel.addEventListener('mousedown', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (!row) return;
    e.preventDefault();
    pick(rows[Number(row.dataset.i)]);
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
  clear.addEventListener('click', () => {
    input.value = '';
    seq++;
    images = { rows: [], loading: false };
    places = { rows: [], loading: false };
    render();
    input.focus();
  });
}

/**
 * Country abbreviations Photon doesn't know: common short forms (English and
 * French) and ISO 3166 alpha-3 codes of countries with frequent humanitarian
 * mapping. Matched against the whole query, ignoring case and spaces.
 */
const COUNTRY_ABBREVIATIONS: Record<string, string> = {
  DRC: 'Democratic Republic of the Congo',
  RDC: 'Democratic Republic of the Congo',
  COD: 'Democratic Republic of the Congo',
  CAR: 'Central African Republic',
  RCA: 'Central African Republic',
  CAF: 'Central African Republic',
  ROC: 'Republic of the Congo',
  COG: 'Republic of the Congo',
  UAE: 'United Arab Emirates',
  USA: 'United States',
  US: 'United States',
  UK: 'United Kingdom',
  GB: 'United Kingdom',
  PNG: 'Papua New Guinea',
  DPRK: 'North Korea',
  ROK: 'South Korea',
  KSA: 'Saudi Arabia',
  BIH: 'Bosnia and Herzegovina',
  OPT: 'Palestine',
  PSE: 'Palestine',
  SSD: 'South Sudan',
  SDN: 'Sudan',
  ETH: 'Ethiopia',
  SOM: 'Somalia',
  KEN: 'Kenya',
  UGA: 'Uganda',
  RWA: 'Rwanda',
  BDI: 'Burundi',
  TZA: 'Tanzania',
  MOZ: 'Mozambique',
  MWI: 'Malawi',
  ZWE: 'Zimbabwe',
  NGA: 'Nigeria',
  NER: 'Niger',
  TCD: 'Chad',
  MLI: 'Mali',
  BFA: 'Burkina Faso',
  CMR: 'Cameroon',
  SLE: 'Sierra Leone',
  LBR: 'Liberia',
  LBY: 'Libya',
  YEM: 'Yemen',
  SYR: 'Syria',
  IRQ: 'Iraq',
  LBN: 'Lebanon',
  AFG: 'Afghanistan',
  PAK: 'Pakistan',
  BGD: 'Bangladesh',
  MMR: 'Myanmar',
  NPL: 'Nepal',
  PHL: 'Philippines',
  IDN: 'Indonesia',
  HTI: 'Haiti',
  VEN: 'Venezuela',
  COL: 'Colombia',
  UKR: 'Ukraine',
  TUR: 'Turkey',
};

interface PhotonFeature {
  geometry: { coordinates: [number, number] };
  properties: {
    name?: string;
    street?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    type?: string;
    osm_key?: string;
    osm_value?: string;
    extent?: [number, number, number, number]; // minLon, maxLat, maxLon, minLat
  };
}

const ZOOM_BY_TYPE: Record<string, number> = { country: 5, state: 7, county: 9, city: 11, district: 13, locality: 13, street: 15, house: 17 };

const PLACE_RANK: Record<string, number> = {
  country: 0,
  state: 1,
  region: 1,
  province: 1,
  county: 1,
  district: 1,
  city: 2,
  town: 2,
  municipality: 2,
  village: 2,
  suburb: 2,
};

function toPlace(ft: PhotonFeature): Place {
  const p = ft.properties;
  const name = p.name ?? p.street ?? p.city ?? 'Unnamed place';
  const context = [p.city !== name ? p.city : '', p.state !== name ? p.state : '', p.country !== name ? p.country : ''].filter(Boolean).join(', ');
  const e = p.extent;
  return {
    name,
    context,
    center: ft.geometry.coordinates,
    bbox: e ? [e[0], e[3], e[2], e[1]] : undefined,
    zoom: ZOOM_BY_TYPE[p.type ?? ''] ?? 12,
    rank: p.osm_key === 'place' ? PLACE_RANK[p.osm_value ?? ''] : undefined,
  };
}
