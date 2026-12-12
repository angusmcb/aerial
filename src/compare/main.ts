import './stats'; // must wrap fetch before anything else issues requests
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { Map as MlMap, setWorkerUrl, type RasterSourceSpecification } from 'maplibre-gl';
// MapLibre's worker isn't copied by a Vite build: emit it as an asset (see app/mapview.ts).
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
setWorkerUrl(maplibreWorkerUrl);
import { fetchItem, titilerTiles, type OamItem } from '../stac';
import { registerCog, onCogTile, prefetchHeader, type TileTiming } from './cog';
import { hostStats, resetHost, quantile, fmtBytes } from './stats';

const BASEMAP = 'https://tiles.openfreemap.org/styles/positron';
const HOST_TITILER = 'tiles.imagery.hotosm.org';
const HOST_S3 = 'oin-hotosm-prod.s3.amazonaws.com';

const PRESETS: Array<[string, string]> = [
  ['5eac04b63295f300072a6d5f', 'Maxar 2018 Dar es Salaam (0.30 m, 2.9 GB)'],
  ['6a7c3a93a45360fc942a70ec', 'Msimbazi River Delta drone 2023 (0.05 m, 1.6 GB)'],
  ['59e62beb3d6412ef7220c57e', 'Dar road mosaic drone 2015 (0.05 m, 0.4 GB)'],
];

type Side = 'titiler' | 'direct';
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- state ----------
let item: OamItem | null = null;
let syncing = false;
const cogTimings: TileTiming[] = [];
const settle: Record<Side, number | null> = { titiler: null, direct: null };
const moveStart: Record<Side, number> = { titiler: 0, direct: 0 };
onCogTile((t) => cogTimings.push(t));

// ---------- maps ----------
const hash = new URLSearchParams(location.hash.slice(1));
const start = {
  center: [Number(hash.get('lon') ?? 39.27), Number(hash.get('lat') ?? -6.8)] as [number, number],
  zoom: Number(hash.get('z') ?? 15),
};

function makeMap(container: string): MlMap {
  return new MlMap({ container, style: BASEMAP, ...start, attributionControl: { compact: true } });
}
const maps: Record<Side, MlMap> = { titiler: makeMap('map-titiler'), direct: makeMap('map-direct') };

(Object.keys(maps) as Side[]).forEach((side) => {
  const m = maps[side];
  const other = maps[side === 'titiler' ? 'direct' : 'titiler'];
  m.on('move', () => {
    if (syncing) return;
    syncing = true;
    other.jumpTo({ center: m.getCenter(), zoom: m.getZoom(), bearing: m.getBearing(), pitch: m.getPitch() });
    syncing = false;
  });
  m.on('movestart', () => (moveStart[side] = performance.now()));
  m.on('idle', () => {
    if (moveStart[side]) settle[side] = performance.now() - moveStart[side];
    moveStart[side] = 0;
  });
  m.on('moveend', () => side === 'titiler' && writeHash());
});

function writeHash(): void {
  const c = maps.titiler.getCenter();
  const p = new URLSearchParams({ lat: c.lat.toFixed(5), lon: c.lng.toFixed(5), z: maps.titiler.getZoom().toFixed(2) });
  if (item) p.set('item', item.id);
  history.replaceState(null, '', `#${p}`);
}

function firstSymbolLayer(m: MlMap): string | undefined {
  return m.getStyle().layers.find((l) => l.type === 'symbol')?.id;
}

function whenStyled(m: MlMap): Promise<void> {
  return m.isStyleLoaded() ? Promise.resolve() : new Promise((r) => m.once('load', () => r()));
}

function nativeZoom(it: OamItem): number {
  const lat = ((it.bbox[1] + it.bbox[3]) / 2) * (Math.PI / 180);
  return Math.min(22, Math.ceil(Math.log2((2 * 20037508.34 * Math.cos(lat)) / (256 * it.gsd))));
}

async function setImagery(side: Side, bust?: string): Promise<void> {
  if (!item) return;
  const m = maps[side];
  await whenStyled(m);
  if (m.getLayer('imagery')) m.removeLayer('imagery');
  if (m.getSource('imagery')) m.removeSource('imagery');
  const tiles =
    side === 'titiler'
      ? titilerTiles(item.id, bust)
      : registerCog(`${item.id}-${bust ?? 'live'}`, bust ? `${item.cogUrl}?cb=${bust}` : item.cogUrl);
  const src: RasterSourceSpecification = {
    type: 'raster',
    tiles: [tiles],
    tileSize: 256,
    bounds: item.bbox,
    minzoom: 8,
    maxzoom: nativeZoom(item),
  };
  m.addSource('imagery', src);
  m.addLayer({ id: 'imagery', type: 'raster', source: 'imagery' }, firstSymbolLayer(m));
  moveStart[side] = performance.now();
}

// ---------- item loading ----------
async function loadItem(id: string, fly: boolean): Promise<void> {
  $('item-info').textContent = 'Loading item…';
  try {
    item = await fetchItem(id.trim());
  } catch (err) {
    $('item-info').textContent = String(err);
    return;
  }
  const sizeTxt = item.fileSize ? ` · ${fmtBytes(item.fileSize)}` : '';
  $('item-info').textContent = `${item.title} · ${item.date || 'no date'} · ${item.gsd.toFixed(2)} m · ${item.crs ?? '?'}${sizeTxt}`;
  if (fly) maps.titiler.fitBounds(item.bbox, { padding: 40, duration: 0 });
  await Promise.all([setImagery('titiler'), setImagery('direct')]);
  writeHash();
}

// ---------- benchmark ----------
interface Run {
  side: Side;
  zoom: number;
  settleMs: number;
  requests: number;
  bytes: number;
  medianReqMs: number;
  headerMs?: number;
  medianTileMs?: number;
}
const runs: Run[] = [];

function idle(m: MlMap): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => m.once('idle', () => r())));
}

async function benchmark(): Promise<void> {
  if (!item) return;
  const btn = $<HTMLButtonElement>('bench');
  btn.disabled = true;
  const bust = $<HTMLInputElement>('bust').checked ? String(Date.now()) : undefined;
  // Sequential so the two paths never compete for bandwidth.
  for (const side of ['titiler', 'direct'] as Side[]) {
    btn.textContent = `Running ${side}…`;
    const host = side === 'titiler' ? HOST_TITILER : HOST_S3;
    resetHost(host);
    cogTimings.length = 0;
    const t0 = performance.now();
    let headerMs: number | undefined;
    if (side === 'direct' && bust) {
      registerCog(`${item.id}-${bust}`, `${item.cogUrl}?cb=${bust}`);
      headerMs = await prefetchHeader(`${item.id}-${bust}`);
    }
    await setImagery(side, bust);
    await idle(maps[side]);
    const s = hostStats(host);
    runs.unshift({
      side,
      zoom: maps[side].getZoom(),
      settleMs: performance.now() - t0,
      requests: s.requests,
      bytes: s.bytes,
      medianReqMs: quantile(s.durations, 0.5),
      headerMs,
      medianTileMs: side === 'direct' ? quantile(cogTimings.map((t) => t.ms), 0.5) : undefined,
    });
    renderRuns();
  }
  btn.textContent = 'Benchmark this view';
  btn.disabled = false;
}

function ms(n: number | undefined): string {
  return n === undefined || Number.isNaN(n) ? '–' : `${Math.round(n)} ms`;
}

function renderRuns(): void {
  $('runs').innerHTML = runs
    .map(
      (r) => `<tr class="${r.side}"><td>${r.side === 'titiler' ? 'TiTiler' : 'Direct COG'}</td><td>z${r.zoom.toFixed(1)}</td>
      <td><b>${ms(r.settleMs)}</b></td><td>${r.requests}</td><td>${fmtBytes(r.bytes)}</td><td>${ms(r.medianReqMs)}</td>
      <td>${ms(r.headerMs)}</td><td>${ms(r.medianTileMs)}</td></tr>`,
    )
    .join('');
}

// ---------- live stats ----------
function liveStats(): void {
  const t = hostStats(HOST_TITILER);
  const d = hostStats(HOST_S3);
  const levels = [...new Set(cogTimings.slice(-50).map((x) => x.level))].sort().join(',');
  $('stats-titiler').textContent =
    `${t.requests} req · ${fmtBytes(t.bytes)} · median ${ms(quantile(t.durations, 0.5))} · last view ${ms(settle.titiler ?? undefined)}`;
  $('stats-direct').textContent =
    `${d.requests} req · ${fmtBytes(d.bytes)} · median ${ms(quantile(d.durations, 0.5))} · tile ${ms(quantile(cogTimings.map((x) => x.ms), 0.5))} · ovr ${levels || '–'} · last view ${ms(settle.direct ?? undefined)}`;
}
setInterval(liveStats, 500);

// ---------- controls ----------
const sel = $<HTMLSelectElement>('preset');
sel.innerHTML = PRESETS.map(([id, label]) => `<option value="${id}">${label}</option>`).join('');
sel.addEventListener('change', () => {
  $<HTMLInputElement>('item-id').value = sel.value;
  loadItem(sel.value, true);
});
$('load').addEventListener('click', () => loadItem($<HTMLInputElement>('item-id').value, true));
$('item-id').addEventListener('keydown', (e) => e.key === 'Enter' && loadItem($<HTMLInputElement>('item-id').value, true));
$('bench').addEventListener('click', benchmark);

// Debug handle for scripted benchmarks from the console.
(window as unknown as { oam: unknown }).oam = { maps, runs, benchmark };

const initial = hash.get('item') ?? PRESETS[0][0];
$<HTMLInputElement>('item-id').value = initial;
if (PRESETS.some(([id]) => id === initial)) sel.value = initial;
loadItem(initial, !hash.has('lat'));
