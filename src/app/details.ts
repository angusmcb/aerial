// The details of one image, in a dialog: what the list and map leave out
// (item ID, files and their URLs, size, projection, uploaded date, the STAC
// item itself), each ID and URL with a copy button. Opened from the ⓘ on a
// card, or the I key (the active image). A
// capture's card opens on its first scene, with arrows through its scenes.
// Three sources, each drawn as it answers: the image's STAC item, TiTiler's
// /info for its bands (already in the browser cache from the prefetch, see
// items.ts), and the buildings catalogue's item for the image.
import { PREVIEW_URL, STAC_URL, titilerFetch } from '../stac';
import { displaySub, displayTitle, EDGE_TILES, fmtBytes, fmtDate, fmtGsd, platformLabel, previewUrl, renderSettings, sourceLabel, tileUrl, type Footprint } from './oam';

/** What main.ts knows of an image that the footprint doesn't carry. */
export interface DetailsExtras {
  area?: { m2: number; measured: boolean };
  buildings?: number;
  country?: string;
  /** Whether its tiles ask for nodata=0 (items.ts), if known. */
  nodata?: boolean;
  /** A link that opens this viewer on the image. */
  link: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const stacItemUrl = (f: Footprint) => `${STAC_URL}/collections/${encodeURIComponent(f.collection)}/items/${encodeURIComponent(f.id)}`;

const BUILDINGS_STAC = 'https://buildings.angusmcb.com/stac';
const buildingsItemUrl = (f: Footprint) => `${BUILDINGS_STAC}/collections/${encodeURIComponent(f.collection)}/items/${encodeURIComponent(f.id)}.json`;
const infoUrl = (f: Footprint) => `${PREVIEW_URL}/collections/${f.collection}/items/${f.id}/info?assets=${f.assetName}`;

/** JSON fetched once per URL; null for a 404 (the buildings catalogue: not
 * processed yet). A failure is asked again next time. */
const fetched = new Map<string, Promise<any>>();
function getJson(url: string, get: (u: string) => Promise<Response> = (u) => fetch(u)): Promise<any> {
  let p = fetched.get(url);
  if (!p) {
    p = get(url).then((r) => {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    p.catch(() => fetched.delete(url));
    fetched.set(url, p);
  }
  return p;
}

type Loaded = { state: 'loading' } | { state: 'ok'; json: any } | { state: 'failed' };
interface Sources { item: Loaded; info: Loaded; buildings: Loaded }

let dialog: HTMLDialogElement | null = null;
let shown: { scenes: Footprint[]; index: number; extras: (f: Footprint) => DetailsExtras } | null = null;
let drawn = 0; // which drawing a STAC answer belongs to

export const detailsOpen = () => !!dialog?.open;

export function openDetails(scenes: Footprint[], index: number, extras: (f: Footprint) => DetailsExtras): void {
  if (!scenes.length) return;
  shown = { scenes, index: Math.max(0, Math.min(index, scenes.length - 1)), extras };
  const d = dialog ?? (dialog = makeDialog());
  draw();
  if (!d.open) d.showModal();
  d.querySelector<HTMLElement>('.details-close')?.focus();
}

function makeDialog(): HTMLDialogElement {
  const d = document.createElement('dialog');
  d.className = 'details';
  d.setAttribute('aria-labelledby', 'details-title');
  document.body.append(d);
  // A click on the backdrop (outside the box) closes it.
  d.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t === d) {
      const r = d.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
      return;
    }
    const button = t.closest<HTMLButtonElement>('button');
    if (!button) return;
    if (button.classList.contains('details-close')) d.close();
    else if (button.dataset.copy != null) void copy(button);
    else if (button.dataset.scene && shown) {
      shown.index += button.dataset.scene === 'next' ? 1 : -1;
      draw();
    }
  });
  d.addEventListener('keydown', (e) => {
    // Arrows step through a capture's scenes; nothing else hears them here.
    if (!shown || shown.scenes.length < 2) return;
    const step = e.key === 'ArrowRight' || e.key === ']' ? 1 : e.key === 'ArrowLeft' || e.key === '[' ? -1 : 0;
    const next = shown.index + step;
    if (!step || next < 0 || next >= shown.scenes.length) return;
    e.preventDefault();
    shown.index = next;
    draw();
  });
  return d;
}

async function copy(button: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(button.dataset.copy!);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Failed';
  }
  button.classList.add('done');
  setTimeout(() => {
    button.textContent = 'Copy';
    button.classList.remove('done');
  }, 1400);
}

// ---------- drawing ----------

type Row = [label: string, value: string];
const text = (label: string, v: string | number | null | undefined): Row | null =>
  v == null || v === '' ? null : [label, esc(String(v))];
const copyButton = (v: string, what: string) =>
  `<button type="button" class="details-copy" data-copy="${esc(v)}" aria-label="Copy ${esc(what)}">Copy</button>`;
/** A value to copy: an ID, in monospace. */
const code = (label: string, v: string | null | undefined): Row | null =>
  v ? [label, `<span class="details-value"><code>${esc(v)}</code>${copyButton(v, label)}</span>`] : null;
/** A URL: a link, its address shown in full, and a copy button. */
const url = (label: string, href: string | null | undefined, note = ''): Row | null =>
  href ? [label, `<span class="details-value"><a href="${esc(href)}" target="_blank" rel="noopener" class="details-url">${esc(href)}</a>${copyButton(href, label)}</span>${note ? `<span class="details-note">${note}</span>` : ''}`] : null;

function section(title: string, rows: Array<Row | null>): string {
  const kept = rows.filter((r): r is Row => !!r);
  if (!kept.length) return '';
  return `<section><h3>${title}</h3><dl>${kept.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl></section>`;
}

const round = (n: number) => Math.round(n * 1e5) / 1e5;
const fmtBbox = (b: number[]) => b.map(round).join(', ');
const fmtDateTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' });
};
const fmtArea = (m2: number) => m2 < 1e6 ? `${Math.round(m2 / 1e4).toLocaleString()} ha` : `${(m2 / 1e6).toLocaleString(undefined, { maximumFractionDigits: 1 })} km²`;

function draw(): void {
  if (!dialog || !shown) return;
  const n = ++drawn;
  const { scenes, index } = shown;
  const f = scenes[index]!;
  const sources: Sources = { item: { state: 'loading' }, info: { state: 'loading' }, buildings: { state: 'loading' } };
  const paint = () => {
    if (n !== drawn || !dialog) return;
    // Redrawn whole: keep the scroll position and the focused button.
    const body_ = dialog.querySelector('.details-body');
    const top = dialog.scrollTop;
    const focus = (document.activeElement as HTMLElement | null)?.closest('dialog.details') ? document.activeElement?.getAttribute('aria-label') : null;
    dialog.innerHTML = body(f, shown!.extras(f), sources);
    dialog.scrollTop = body_ ? top : 0;
    const again = focus ? [...dialog.querySelectorAll<HTMLElement>('button')].find((b) => b.getAttribute('aria-label') === focus) : null;
    (again ?? dialog.querySelector<HTMLElement>('.details-close'))?.focus({ preventScroll: true });
  };
  dialog.innerHTML = '';
  paint();
  const load = (k: keyof Sources, p: Promise<any>) => p.then(
    (json) => { sources[k] = { state: 'ok', json }; paint(); },
    () => { sources[k] = { state: 'failed' }; paint(); },
  );
  void load('item', getJson(stacItemUrl(f)));
  void load('info', getJson(infoUrl(f), titilerFetch));
  void load('buildings', getJson(buildingsItemUrl(f)));
}

/** Bands from TiTiler's /info: how many, of what type, and what each is. */
function bandRows(f: Footprint, x: DetailsExtras, info: Loaded, visual: any): Array<Row | null> {
  if (info.state === 'loading') return [text('Bands', '…')];
  const i = info.state === 'ok' ? info.json?.[f.assetName] : null;
  const settings = renderSettings(f, x.nodata ?? f.collection !== 'planet-opendata');
  if (!i) return [text('Bands', info.state === 'failed' ? 'Couldn’t read the file’s band information' : null), text('Drawn with', settings)];
  const stacBands: any[] = visual?.bands ?? [];
  const names = Array.from({ length: i.count as number }, (_, k) => {
    const ci = i.colorinterp?.[k];
    const desc = i.band_descriptions?.[k]?.[1];
    const common = stacBands[k]?.['eo:common_name'];
    const name = ci && ci !== 'undefined' && ci !== 'gray' ? ci : common ?? (desc && !/^b\d+$/.test(desc) ? desc : ci ?? '');
    return `${k + 1}: ${name || '?'}`;
  });
  const nodata = ({ Mask: 'internal mask', Alpha: 'alpha band', Nodata: `nodata value${i.nodata_value != null ? ` ${i.nodata_value}` : ''}`, None: 'none marked' } as Record<string, string>)[i.nodata_type] ?? i.nodata_type;
  const scaled = (i.scales ?? []).some((v: number) => v !== 1) || (i.offsets ?? []).some((v: number) => v !== 0);
  return [
    text('Bands', `${i.count} × ${i.dtype}`),
    text('Band order', names.join(' · ')),
    text('Empty areas', nodata),
    text('Overviews', i.overviews?.length ? `${i.overviews.length} levels, down to 1/${i.overviews.at(-1)}` : 'none (slow to view zoomed out)'),
    text('Scale/offset', scaled ? `${i.scales.join(', ')} / ${i.offsets.join(', ')}` : null),
    text('Drawn with', settings || 'TiTiler defaults'),
  ];
}

/** The buildings detected in it: the buildings catalogue's item. */
function buildingRows(f: Footprint, x: DetailsExtras, b: Loaded, imageArea?: number): Array<Row | null> {
  if (b.state === 'loading') return [text('Status', '…')];
  if (b.state === 'failed') return [text('Status', 'Couldn’t reach the buildings catalogue')];
  if (!b.json) return [text('Status', 'Not processed yet')];
  const p = b.json.properties ?? {};
  const count: number | undefined = p['buildings:count'] ?? x.buildings;
  const area: number | undefined = p['buildings:area_m2'];
  const m = p['buildings:models'] ?? {};
  const inf = p['buildings:inference'] ?? {};
  const assets: Record<string, any> = b.json.assets ?? {};
  const version = p['buildings:version'];
  return [
    text('Detected', count != null ? (count ? `${count.toLocaleString()} buildings` : 'None found') : null),
    text('Building area', area ? `${fmtArea(area)}${imageArea ? ` (${(100 * area / imageArea).toLocaleString(undefined, { maximumFractionDigits: 1 })}% of the image)` : ''}` : null),
    text('Average size', area && count ? `${Math.round(area / count).toLocaleString()} m²` : null),
    text('Version', version),
    text('Processed', p.created ? fmtDateTime(p.created) : null),
    text('Model', m.footprint?.architecture),
    text('Backbone', m.backbone?.repository),
    text('Model input', inf.model_gsd_m ? `${fmtGsd(inf.model_gsd_m)} per pixel` : null),
    text('Threshold', p['buildings:threshold']),
    url('STAC item', buildingsItemUrl(f)),
    ...Object.entries(assets).map(([k, a]) => url(k, a?.href, [a?.title, a?.['file:size'] ? fmtBytes(a['file:size']) : ''].filter(Boolean).map((t) => esc(String(t))).join(' · '))),
    version ? url('Vector tiles', `${EDGE_TILES}/buildings/${encodeURIComponent(f.collection)}/${encodeURIComponent(f.id)}/${encodeURIComponent(version)}/{z}/{x}/{y}.mvt`, 'XYZ, Mapbox Vector Tiles') : null,
  ];
}

function body(f: Footprint, x: DetailsExtras, src: Sources): string {
  const item = src.item.state === 'ok' ? src.item.json : null;
  const stac = src.item.state === 'ok' && !item ? 'failed' : src.item.state;
  const p = item?.properties ?? {};
  const assets: Record<string, any> = item?.assets ?? {};
  const visual = assets[f.assetName] ?? assets.visual;
  const shape: number[] | undefined = visual?.['proj:shape'];
  const scenes = shown!.scenes;
  const sceneNav = scenes.length > 1
    ? `<div class="details-scenes">
        <button type="button" data-scene="prev" aria-label="Previous scene" ${shown!.index === 0 ? 'disabled' : ''}>‹</button>
        <span>Scene ${shown!.index + 1} of ${scenes.length}</span>
        <button type="button" data-scene="next" aria-label="Next scene" ${shown!.index === scenes.length - 1 ? 'disabled' : ''}>›</button>
      </div>` : '';
  const uploaded = f.uploaded || p.created || p.ingestion_datetime;
  const processed = p['processing:datetime'];

  // Files: the one drawn first, then the rest STAC lists (the original
  // upload, metadata, thumbnail…); before STAC answers, the footprint's own.
  const fileRows: Array<Row | null> = [];
  const describe = (a: any, k: string) => [a?.title !== k ? a?.title : '', a?.['file:size'] ? fmtBytes(a['file:size']) : ''].filter(Boolean).map((s) => esc(String(s))).join(' · ');
  if (item) {
    const order = Object.keys(assets).sort((a, b) => Number(b === f.assetName) - Number(a === f.assetName));
    for (const k of order) fileRows.push(url(k === f.assetName ? `${k} (shown)` : k, assets[k]?.href?.replace(/^http:\/\//, 'https://'), describe(assets[k], k)));
  } else {
    fileRows.push(url(`${f.assetName} (shown)`, f.cogUrl, f.fileSize ? fmtBytes(f.fileSize) : ''));
    fileRows.push(url('thumbnail', f.thumbnail));
  }

  const others = (f.alsoIn ?? []).map((o) => code(`Also in ${sourceLabel(o.collection)}`, o.id));

  return `
    <header class="details-head">
      <img src="${esc(previewUrl(f, 256, false, f.collection !== 'planet-opendata'))}" alt="" />
      <div>
        <h2 id="details-title">${esc(displayTitle(f))}</h2>
        <p>${esc(displaySub(f))}</p>
        ${f.title.trim().toLowerCase() !== displayTitle(f).toLowerCase() ? `<p class="details-orig" title="The title as uploaded">${esc(f.title)}</p>` : ''}
      </div>
      <button type="button" class="details-close" aria-label="Close">×</button>
    </header>
    ${sceneNav}
    <div class="details-body">
      ${section('Identifiers', [
        code('Item ID', f.id),
        text('Collection', `${sourceLabel(f.collection)} (${f.collection})`),
        url('Link here', x.link),
        url('STAC item', stacItemUrl(f)),
      ])}
      ${section('Image', [
        text('Captured', f.date ? fmtDate(f.date) : 'Unknown'),
        text('Uploaded', uploaded ? fmtDate(uploaded) : stac === 'loading' ? '…' : null),
        text('Processed', processed ? fmtDateTime(processed) : null),
        text('Provider', f.provider),
        text('Platform', platformLabel(f.platform)),
        text('Sensor', f.sensor),
        text('Resolution', f.gsd != null ? `${fmtGsd(f.gsd)} per pixel` : null),
        text('Size', shape ? `${shape[1]!.toLocaleString()} × ${shape[0]!.toLocaleString()} px` : null),
        text('Area', x.area ? `${fmtArea(x.area.m2)}${x.area.measured ? '' : ' (bounding box)'}` : null),
        text('Country', x.country ? `${x.country} (approximate)` : null),
        text('Licence', f.license || p.license),
      ])}
      ${section('Location', [
        text('Projection', visual?.['proj:code'] ?? (visual?.['proj:epsg'] ? `EPSG:${visual['proj:epsg']}` : null)),
        code('Bounding box', item?.bbox ? fmtBbox(item.bbox) : null),
      ])}
      ${section('Bands', bandRows(f, x, src.info, visual))}
      ${section('Files', fileRows)}
      ${section('Map tiles', [url('XYZ tiles', tileUrl(f, x.nodata ?? f.collection !== 'planet-opendata'), 'For QGIS, JOSM and other map tools')])}
      ${section('Detected buildings', buildingRows(f, x, src.buildings, x.area?.measured ? x.area.m2 : p['oam:footprint_area']))}
      ${others.length ? section('Duplicates', others) : ''}
      ${stac === 'loading' ? '<p class="details-status">Loading the full STAC item…</p>' : ''}
      ${stac === 'failed' ? '<p class="details-status">Couldn’t load the STAC item: some details are missing.</p>' : ''}
    </div>`;
}
