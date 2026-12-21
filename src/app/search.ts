import { continentIndex } from './continents';
// The search box: images from the catalogue index (title, provider, Vantor
// event, item ID; within the current filters) and places from Photon, OSM's
// geocoder. Choosing an image opens it and a place flies there. It never
// filters the map: one box doing both kept a filter alive that the box no
// longer showed.
import { loadCatalogue, type Entry } from './catalogue';
import { fold, displaySub, displayTitle, fromTileProps, haystackHas, matchesFilters, searchWords, type Filters } from './oam';

type Bbox = [number, number, number, number];

export interface SearchHooks {
  filters(): Filters;
  openImage(props: Record<string, unknown>): void;
  goTo(target: { bbox?: Bbox; center?: [number, number]; zoom?: number; span?: number }): void;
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
  span?: number;
}

type Row =
  | { kind: 'image'; entry: Entry }
  | { kind: 'place'; place: Place };

const MAX_IMAGES = 6;
const language = navigator.language.split('-')[0];
const labels: Record<string, string[]> = {
  en: ['Search places or images', 'Clear search', 'Places', 'Images', 'Searching…', 'No places found', 'No matching images', 'Search unavailable'],
  fr: ['Rechercher un lieu ou une image', 'Effacer', 'Lieux', 'Images', 'Recherche…', 'Aucun lieu trouvé', 'Aucune image trouvée', 'Recherche indisponible'],
  es: ['Buscar lugares o imágenes', 'Borrar', 'Lugares', 'Imágenes', 'Buscando…', 'Sin lugares', 'Sin imágenes', 'Búsqueda no disponible'],
  de: ['Orte oder Bilder suchen', 'Löschen', 'Orte', 'Bilder', 'Suche…', 'Keine Orte gefunden', 'Keine Bilder gefunden', 'Suche nicht verfügbar'],
  pt: ['Pesquisar locais ou imagens', 'Limpar', 'Locais', 'Imagens', 'Pesquisando…', 'Nenhum local encontrado', 'Nenhuma imagem encontrada', 'Pesquisa indisponível'],
  it: ['Cerca luoghi o immagini', 'Cancella', 'Luoghi', 'Immagini', 'Ricerca…', 'Nessun luogo trovato', 'Nessuna immagine trovata', 'Ricerca non disponibile'],
};
const [prompt, clearLabel, placesLabel, imagesLabel, loading, noPlaces, noImages, unavailable] = labels[language] ?? labels.en;
const continents = continentIndex(navigator.language);
const continentLabel = ({ fr: 'Continent', de: 'Kontinent', it: 'Continente', es: 'Continente', pt: 'Continente' } as Record<string, string>)[language] ?? 'Continent';
const PHOTON_LANG = ['en','fr','de','it'].includes(language) ? '&lang=' + language : '';
const nameHas = (name: string, q: string) => searchWords(q).every(w => haystackHas(' ' + searchWords(name).join(' '), w));
// Index country names in the search UI languages plus the visitor's
// locale. An exact alias can then be resolved even if Photon returns a
// different localised name. Leave raw queries intact for city results.
const countries = new Map<string, string>();
function countryName(q: string) {
  const short = COUNTRY_ABBREVIATIONS[q.toUpperCase().replace(/\s+/g, '')];
  if (short) return short;
  if (!countries.size) {
    const regions = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'.split(' ');
    const english = new Intl.DisplayNames('en', { type: 'region' });
    for (const locale of new Set([...Object.keys(labels), navigator.language])) {
      const names = new Intl.DisplayNames(locale, { type: 'region' });
      for (const code of regions) countries.set(fold(names.of(code)!), english.of(code)!);
    }
  }
  return countries.get(fold(q));
}
const PHOTON = 'https://photon.komoot.io/api/';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function createSearch(root: HTMLElement, hooks: SearchHooks): () => void {
  root.lang = labels[language] ? language : 'en';
  root.innerHTML = `
    <button class="search-open" type="button" aria-label="${prompt}">
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4.5 4.5"/></svg>
    </button>
    <div class="search-box">
      <input type="search" id="search-input" dir="auto" placeholder="${prompt}" autocomplete="off" spellcheck="false"
        role="combobox" aria-expanded="false" aria-controls="search-results" aria-label="${prompt}" aria-autocomplete="list" />
      <button class="search-clear" type="button" aria-label="${clearLabel}" hidden>×</button>
    </div>
    <div id="search-results" class="search-results" role="listbox" hidden></div>`;
  const input = root.querySelector<HTMLInputElement>('input')!;
  const clear = root.querySelector<HTMLButtonElement>('.search-clear')!;
  const panel = root.querySelector<HTMLDivElement>('.search-results')!;
  // Phones (app.css): a round button over the map that opens into the bar,
  // which folds back once the box loses focus.
  root.querySelector('.search-open')!.addEventListener('click', () => {
    root.classList.add('open');
    input.focus();
  });
  // iOS lays its keyboard over the page instead of resizing it: the
  // results are kept to the part of the screen still in sight (app.css).
  const vv = window.visualViewport;
  const fitResults = () => vv && root.style.setProperty('--visible-height', `${vv.height}px`);
  vv?.addEventListener('resize', fitResults);
  fitResults();
  let foldTimer = 0;
  input.addEventListener('focus', () => {
    clearTimeout(foldTimer);
    root.classList.add('open');
  });
  // Later, not at once: the × takes the focus away and gives it back.
  input.addEventListener('blur', () => {
    foldTimer = window.setTimeout(() => {
      if (document.activeElement !== input) root.classList.remove('open');
    }, 250);
  });

  let rows: Row[] = [];
  let active = -1;
  let images: { rows: Row[]; loading: boolean } = { rows: [], loading: false };
  let places: { rows: Row[]; loading: boolean } = { rows: [], loading: false };
  let imageError = false;
  let placeError = false;
  let seq = 0;
  let placeAbort: AbortController | null = null;
  let placeTimer = 0;
  /** Enter pressed while places were still loading: act when they arrive. */
  let enterPending = false;

  function close(): void {
    seq++;
    clearTimeout(placeTimer);
    placeAbort?.abort();
    enterPending = false;
    input.removeAttribute('aria-activedescendant');
    panel.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    active = -1;
  }

  function render(): void {
    const q = input.value.trim();
    clear.hidden = !input.value;
    if (!q) return close();
    const previous = rows[active];
    const top = places.rows[0];
    const placesFirst = !images.rows.length || (top?.kind === 'place' &&
      (!!top.place.span || !!countryName(q) || top.place.rank === 0 || fold(top.place.name) === fold(q) || top.place.rank === 2));
    rows = placesFirst ? [...places.rows, ...images.rows] : [...images.rows, ...places.rows];
    active = previous ? rows.indexOf(previous) : -1;
    const parts: string[] = [];
    const rowHtml = (r: Row, i: number): string => {
      const cls = `search-row${i === active ? ' active' : ''}`;
      if (r.kind === 'image') {
        const f = fromTileProps(r.entry.props);
        const sub = displaySub(f);
        return `<div class="${cls}" role="option" dir="auto" id="suggestion-${i}" aria-selected="${i === active}" data-i="${i}"><span class="search-main">${esc(displayTitle(f))}</span><span class="search-sub">${esc(sub)}</span></div>`;
      }
      const p = r.place;
      return `<div class="${cls}" role="option" dir="auto" id="suggestion-${i}" aria-selected="${i === active}" data-i="${i}"><span class="search-main">${esc(p.name)}</span><span class="search-sub">${esc(p.context)}</span></div>`;
    };
    let i = 0;
    function group(label: string, results: Row[], hint: string) {
      parts.push(`<div class="search-group">${label}</div>`);
      for (const r of results) parts.push(rowHtml(r, i++));
      if (!results.length) parts.push(`<div class="search-empty">${hint}</div>`);
    }
    const showPlaces = () => group(placesLabel, places.rows, places.loading ? loading : placeError ? unavailable : noPlaces);
    if (placesFirst) showPlaces();
    group(imagesLabel, images.rows, images.loading ? loading : imageError ? unavailable : noImages);
    if (!placesFirst) showPlaces();
    panel.innerHTML = parts.join('');
    panel.hidden = false;
    if (active >= 0) {
      input.setAttribute('aria-activedescendant', 'suggestion-' + active);
      panel.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'true');
  }

  async function searchImages(q: string, token: number): Promise<void> {
    images = { rows: [], loading: true };
    let entries: Entry[];
    try {
      entries = await loadCatalogue();
    } catch {
      if (token !== seq) return;
      imageError = true;
      entries = [];
    }
    if (token !== seq) return;
    const words = searchWords(q);
    const f = hooks.filters();
    const alias = countryName(q);
    const alternatives = alias ? searchWords(alias) : [];
    const matches = (entry: Entry, terms: string[]) =>
      terms.length > 0 && terms.every(w => haystackHas(entry.haystack, w));
    const hits = words.length ? entries.filter((e) => (matches(e, words) || matches(e, alternatives)) && matchesFilters(e.props, f)) : [];
    const scored = hits.map(entry => {
      const title = searchWords(String(entry.props.title ?? ''));
      const score = title.join(' ') === words.join(' ') ? Infinity : words.filter(w => title.includes(w)).length;
      return { entry, score };
    });
    scored.sort((a, b) => b.score - a.score || String(b.entry.props.acquisition_end ?? '').localeCompare(String(a.entry.props.acquisition_end ?? '')));
    const out: Row[] = [];
    for (const { entry: e } of scored.slice(0, MAX_IMAGES)) out.push({ kind: 'image', entry: e });
    images = { rows: out, loading: false };
    render();
    if (enterPending) enter();
  }

  function searchPlaces(q: string, token: number): void {
    clearTimeout(placeTimer);
    placeAbort?.abort();
    const country = countryName(q);
    if (!searchWords(q).length) {
      places = { rows: [], loading: false };
      return;
    }
    const query = fold(q);
    const exact = continents.find(c => c.aliases.has(query));
    // Australia is also a country. Keep that result first, with the
    // broader Oceania view available in the same list.
    const australia = country === 'Australia';
    const local: Row[] = continents.filter(c => australia ? c.aliases.has('oceania') : exact ? c === exact :
      query.length >= 3 && [...c.aliases].some(alias => alias.startsWith(query))
    ).map(({ name, center, span }) => ({
      kind: 'place', place: { name, center, span, zoom: 2, context: continentLabel },
    }));
    places = { rows: local, loading: !exact };
    if (exact) return;
    // Wait for a pause in typing: Photon is a shared free service.
    placeTimer = window.setTimeout(async () => {
      placeAbort = new AbortController();
      const signal = AbortSignal.any([placeAbort.signal, AbortSignal.timeout(8000)]);
      const ask = async (text: string, extra = '', limit = 5): Promise<Place[]> => {
        const r = await fetch(`${PHOTON}?q=${encodeURIComponent(text)}&limit=${limit}${extra}${PHOTON_LANG}`, { signal });
        if (!r.ok) throw new Error(String(r.status));
        return ((await r.json()).features ?? []).map(toPlace);
      };
      try {
        // Countries first: Photon ranks "Congo" the river above the
        // countries, and doesn't know abbreviations ("DRC" finds a town in
        // Brazil), so ask for a country separately; a country it finds for
        // the text counts only if its name has the typed words.
        const [first, rest] = await Promise.all([
          ask(country ?? q, '&osm_tag=place:country', 1).catch(() => []),
          ask(q),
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
        if (!country) merged.sort((a, b) => Number(fold(b.name) === fold(q)) - Number(fold(a.name) === fold(q)));
        const remote: Row[] = merged.filter(p => !local.some(r => r.kind === 'place' && r.place.name === p.name))
          .slice(0, 5).map(place => ({ kind: 'place', place }));
        places = { rows: country ? [...remote, ...local] : [...local, ...remote], loading: false };
      } catch (err) {
        if (token !== seq || (err as Error).name === 'AbortError') return;
        placeError = true;
        places = { rows: local, loading: false };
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
    if (places.loading || (images.loading && !places.rows.length)) {
      enterPending = true;
      return;
    }
    enterPending = false;
    pick(rows[0]);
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
      hooks.goTo(r.place.bbox ? { bbox: r.place.bbox } : { center: r.place.center, zoom: r.place.zoom, span: r.place.span });
      input.value = r.place.name;
    }
    clear.hidden = false;
    input.blur();
    close();
  }

  function update() {
    imageError = placeError = false;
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
  }
  input.addEventListener('input', update);
  input.addEventListener('focus', () => {
    void loadCatalogue().catch(() => undefined); // start loading early
    if (input.value.trim()) update();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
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
      e.preventDefault();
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
  input.addEventListener('blur', close);
  function reset() {
    input.value = '';
    update();
  }
  clear.addEventListener('click', () => {
    reset();
    input.focus();
  });
  return reset;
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
