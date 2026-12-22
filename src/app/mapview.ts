// The map: OpenFreeMap basemap, OAM footprints at every zoom, and a preview of
// the selected images (each a 512 px placeholder, then TiTiler tiles).
import { addProtocol, AttributionControl, LngLat, Map as MlMap, MercatorCoordinate, ScaleControl, setWorkerUrl, type ExpressionSpecification, type MapGeoJSONFeature, type LngLatBoundsLike, type MapSourceDataEvent, type VectorTileSource } from 'maplibre-gl';
import { extent as buildingExtent, sourceUrl as archiveSourceUrl, tileUrl as archiveTileUrl, useEarlyReads, warm as warmBuildingTiles } from './archives';
import { pageReads } from './earlyreads';
// MapLibre starts its worker from a file next to its own module, which a
// Vite build doesn't copy (the built site would draw no map data). Its code
// is bundled in as text instead (it imports nothing) and started from a
// blob, which also saves a request.
import maplibreWorkerCode from 'maplibre-gl/dist/maplibre-gl-worker.mjs?raw';
// OpenFreeMap Positron, inlined at build time (see vite.config.ts).
import basemapStyle, { compactTiles } from 'virtual:basemap-style';
import { cleaned } from './edges';
import { tiledOf, type TiledCapture } from './tiled';
import { titilerFetch } from '../stac';
import {
  FOOTPRINT_LAYER,
  FOOTPRINT_MAX_ZOOM,
  FOOTPRINTS_PMTILES,
  PREVIEW_MIN_ZOOM,
  footprintFilter,
  nativeZoom,
  previewUrl,
  tileUrl,
  type Filters,
  type Footprint,
} from './oam';

const ACCENT = '#d63f3f';
const LINE = '#2b5fab';
const IMAGE_FIT_PADDING = 60;
/** Footprints smaller than this on screen (px, longest side) also get a dot. */
const DOT_BELOW_PX = 10;

type Bbox = [number, number, number, number];
type LandingView = { center: MercatorCoordinate; zoom: number; flat: boolean };
type LandingTileSource = { template: string; tileSize: 256 | 512; minZoom: number; maxZoom: number; bounds?: Bbox };

// (Without its source-map comment, which from a blob can only 404.)
setWorkerUrl(URL.createObjectURL(new Blob([maplibreWorkerCode.replace(/\n\/\/# sourceMappingURL=.*\s*$/, '')], { type: 'text/javascript' })));

// Low zoom tiles built with this page omit translations Positron never uses.
// Keep the original URL available for old cached pages and partial deployments.
addProtocol('aerial-basemap', async ({ url }, { signal }) => {
  const original = url.slice('aerial-basemap://'.length);
  try {
    const response = await fetch(new URL(compactTiles[original], document.baseURI), { signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const data = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return { data };
  } catch {
    signal.throwIfAborted();
    const response = await fetch(original, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${original}`);
    return { data: await response.arrayBuffer() };
  }
});

export interface MapView {
  map: MlMap;
  ready: Promise<void>;
  preconnectBasemap(): void;
  warmBasemap(bbox: LngLatBoundsLike, maxZoom: number): void;
  warmBuildings(imageId: string, bbox: Bbox, maxZoom: number): void;
  warmImagery(f: Footprint, bbox: Bbox, nodata: boolean, maxZoom: number): void;
  warmTiles(f: Footprint, bbox: Bbox | undefined, nodata: boolean, max?: number): void;
  setFilters(f: Filters): void;
  /** Show an image on top of the others; with `keep`, images not in it go once this one is drawn. */
  showImage(f: Footprint, opts?: { bbox?: Bbox; nodata?: boolean }, keep?: string[]): void;
  /** Take every image not in `keep` off the map now. */
  hideImages(keep: string[]): void;
  setPlaceholder(f: Footprint, bbox: Bbox, nodata: boolean): void;
  /** Highlight these images' outlines (one image, or a capture's scenes). */
  setHover(ids: string | string[] | null): void;
  setDuplicates(ids: string[]): void;
  addShape(f: Footprint, geometry: GeoJSON.Polygon): void;
  /** Whether the footprint tiles carry this image's real outline (not its bounding box). */
  hasOutline(id: string): boolean;
  /** Ground area (m²) inside that outline, once a tile is known to hold all of it. */
  outlineArea(id: string, exact: Bbox | undefined): number | undefined;
  visibleFootprints(): MapGeoJSONFeature[];
  countVisibleFootprints(): number;
  /** exact: footprints containing the point; near: dots within a few px. */
  footprintsAt(point: [number, number]): { exact: MapGeoJSONFeature[]; near: MapGeoJSONFeature[] };
  previewLoaded(): boolean;
  /** Detected buildings over a selected image (a TileJSON URL), or none. */
  setBuildings(imageId: string, archive: string | null): void;
  setBuildingsVisible(visible: boolean): void;
  /** Captures drawn as one mosaic from its minzoom in, their own tiles
   * only below it (mosaic.ts); replaces the previous list. */
  setMosaics(list: Array<{ tiles: string; bounds: Bbox; minzoom: number; maxzoom: number; members: string[] }>): void;
  /** Listed tiled captures (tiled.ts): one outline each, in place of their tiles' boxes. */
  setTiled(list: TiledCapture[], excluded: string[]): void;
}

// The regular weight, drawn from the system font when the build inlined the
// style (which then has no glyphs URL: see withoutDownloads in vite.config.ts).
const REGULAR_FONT = typeof basemapStyle === 'string' || basemapStyle.glyphs ? ['Noto Sans Regular'] : ['Noto Sans Regular', 'system-ui'];

const WATER = '#c9d6df';

/**
 * Soft light and shadow over the globe (.globe-shade in app.css), kept on
 * its outline as it moves. MapLibre has no call for the globe's size on
 * screen, so its edge is found from the map itself: a screen point is on
 * the globe where turning it into a position and back lands on the same
 * point. Fades out as the globe grows past the screen, by zoom 5.
 */
function shadeGlobe(map: MlMap): void {
  const el = document.createElement('div');
  el.className = 'globe-shade';
  map.getContainer().appendChild(el);
  const place = () => {
    const opacity = Math.min(1, Math.max(0, (5 - map.getZoom()) / 2));
    const { clientWidth: w, clientHeight: h } = map.getCanvas();
    const on = (x: number, y: number) => {
      const p = map.project(map.unproject([x, y]));
      return Math.hypot(p.x - x, p.y - y) < 0.5;
    };
    // Distance from the screen centre to the edge along (dx, dy), to 0.01 px.
    const edge = (dx: number, dy: number) => {
      let [lo, hi] = [0, Math.hypot(w, h)];
      for (let i = 0; i < 18; i++) {
        const mid = (lo + hi) / 2;
        if (on(w / 2 + dx * mid, h / 2 + dy * mid)) lo = mid;
        else hi = mid;
      }
      return lo;
    };
    const [right, left, down, up] = opacity ? [edge(1, 0), edge(-1, 0), edge(0, 1), edge(0, -1)] : [0, 0, 0, 0];
    const r = (right + left + down + up) / 4;
    if (r < 1) {
      el.style.display = 'none';
      return;
    }
    const [x, y] = [w / 2 + (right - left) / 2, h / 2 + (down - up) / 2];
    Object.assign(el.style, { display: '', opacity: String(opacity), left: `${x - r}px`, top: `${y - r}px`, width: `${2 * r}px`, height: `${2 * r}px` });
  };
  map.on('move', place);
  map.on('resize', place);
  place();
}

export function createMapView(container: string, start: { center: [number, number]; zoom: number }): MapView {
  const map = new MlMap({
    container, style: basemapStyle, ...start, attributionControl: false,
    transformRequest: (url, kind) => kind === 'Tile' && compactTiles[url] && typeof DecompressionStream !== 'undefined'
      ? { url: `aerial-basemap://${url}` }
      : { url },
  });
  map.addControl(new ScaleControl({ maxWidth: 72 }), 'bottom-left');
  const mapElement = map.getContainer();
  // Distances on the world overview depend heavily on where they are measured.
  const updateScaleVisibility = () => mapElement.classList.toggle('scale-out-of-range', map.getZoom() < 4);
  updateScaleVisibility();
  // The scale rounds to new distances several times during a camera zoom.
  // Show the settled scale so those label and width changes don't flash.
  map.on('zoomstart', () => mapElement.classList.add('zooming'));
  map.on('zoomend', () => {
    updateScaleVisibility();
    mapElement.classList.remove('zooming');
  });
  const compactTileUrl = Object.keys(compactTiles)[0];
  const basemapOrigin = compactTileUrl && typeof DecompressionStream !== 'undefined'
    ? new URL(compactTileUrl).origin
    : null;
  let basemapPreconnectedAt = 0; // A hint in the original HTML ran at navigation start.
  function preconnectBasemap(): void {
    if (!basemapOrigin) return;
    const previous = document.head.querySelector(`link[rel="preconnect"][href="${basemapOrigin}"]`);
    const now = performance.now();
    // An unused socket can expire even if its link is still in the document.
    if (previous && now - basemapPreconnectedAt < 8000) return;
    previous?.remove();
    const link = document.createElement('link');
    link.rel = 'preconnect';
    link.crossOrigin = 'anonymous';
    link.href = basemapOrigin;
    document.head.appendChild(link);
    basemapPreconnectedAt = now;
  }
  if (basemapOrigin) {
    const preconnectOnZoom = () => {
      // Compact tiles cover z0–3. Warm the remote host one level before
      // MapLibre starts asking for its tiles.
      if (map.getZoom() < 3) return;
      map.off('zoom', preconnectOnZoom);
      preconnectBasemap();
    };
    map.on('zoom', preconnectOnZoom);
    preconnectOnZoom();
  }
  function landingView(bbox: LngLatBoundsLike, maxZoom: number): LandingView | null {
    if (map.getPitch() || map.getRoll() || Object.values(map.getPadding()).some(Boolean)) return null;
    const camera = map.cameraForBounds(bbox, { padding: IMAGE_FIT_PADDING, maxZoom });
    if (!camera?.center || camera.zoom === undefined) return null;
    // MapLibre's globe becomes flat at z12. Below that, the viewport
    // edges cannot be predicted using a Mercator rectangle.
    return { center: MercatorCoordinate.fromLngLat(LngLat.convert(camera.center).wrap()), zoom: camera.zoom, flat: camera.zoom >= 12 };
  }

  const warmedLandingTiles = new Set<string>();
  /** The (up to 4) tiles of a source nearest the landing view's centre. */
  function landingTiles(landing: LandingView, source: Omit<LandingTileSource, 'template'>): Array<[number, number, number]> {
    const zoom = source.tileSize === 256 ? Math.round(landing.zoom + 1) : Math.floor(landing.zoom);
    if (zoom < source.minZoom) return [];
    const z = Math.min(zoom, source.maxZoom);
    const tiles = 2 ** z;
    const x = landing.center.x * tiles;
    const y = landing.center.y * tiles;
    const tilePixels = 512 * 2 ** (landing.zoom - z);
    const { clientWidth, clientHeight } = map.getCanvas();
    // On the globe, warm only the tile containing the landing center.
    const halfWidth = landing.flat ? clientWidth / (2 * tilePixels) : 0;
    const halfHeight = landing.flat ? clientHeight / (2 * tilePixels) : 0;
    const [west, south, east, north] = source.bounds ?? [-180, -85.051129, 180, 85.051129];
    if (west > east) return [];
    const nw = MercatorCoordinate.fromLngLat([west, north]);
    const se = MercatorCoordinate.fromLngLat([east, south]);
    const minCol = Math.floor(nw.x * tiles), maxCol = Math.ceil(se.x * tiles);
    const minRow = Math.max(0, Math.floor(nw.y * tiles)), maxRow = Math.min(tiles, Math.ceil(se.y * tiles));
    const lastCol = landing.flat ? Math.ceil(x + halfWidth) - 1 : Math.floor(x);
    const lastRow = landing.flat ? Math.ceil(y + halfHeight) - 1 : Math.floor(y);
    const visible: { col: number; row: number; distance: number }[] = [];
    for (let col = Math.floor(x - halfWidth); col <= lastCol; col++) {
      const wrapped = (col + tiles) % tiles;
      if (wrapped < minCol || wrapped >= maxCol) continue;
      for (let row = Math.max(minRow, Math.floor(y - halfHeight)); row <= Math.min(maxRow - 1, lastRow); row++) {
        visible.push({ col: wrapped, row, distance: Math.hypot(col + 0.5 - x, row + 0.5 - y) });
      }
    }
    visible.sort((a, b) => a.distance - b.distance);
    return visible.slice(0, 4).map(({ col, row }) => [z, col, row]);
  }
  function warmLandingTiles(landing: LandingView, source: LandingTileSource): void {
    for (const [z, col, row] of landingTiles(landing, source)) {
      const url = source.template.replace('{z}', String(z)).replace('{x}', String(col)).replace('{y}', String(row));
      if (warmedLandingTiles.has(url)) continue;
      warmedLandingTiles.add(url);
      void titilerFetch(url, { priority: 'low' }).then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await response.arrayBuffer(); // Finish the download so MapLibre can use the HTTP cache.
      }).catch(() => warmedLandingTiles.delete(url));
    }
  }

  function warmBasemap(bbox: LngLatBoundsLike, maxZoom: number): void {
    const source = typeof basemapStyle === 'string' ? undefined : basemapStyle.sources.openmaptiles;
    if (source?.type !== 'vector' || source.tiles?.length !== 1 || source.scheme === 'tms') return;
    const landing = landingView(bbox, maxZoom);
    if (landing?.flat) warmLandingTiles(landing, { template: source.tiles[0], tileSize: 512, minZoom: source.minzoom ?? 0, maxZoom: source.maxzoom ?? 22 });
  }

  function warmImagery(f: Footprint, bbox: Bbox, nodata: boolean, maxZoom: number): void {
    const landing = landingView(bbox, maxZoom);
    if (landing?.flat) warmLandingTiles(landing, {
      template: tileUrl(f, nodata),
      tileSize: 256,
      minZoom: PREVIEW_MIN_ZOOM,
      maxZoom: nativeZoom(f.gsd, (bbox[1] + bbox[3]) / 2),
      bounds: bbox,
    });
  }

  function warmBuildings(imageId: string, bbox: Bbox, maxZoom: number): void {
    const archive = buildings.get(imageId)?.url;
    const landing = archive && landingView(bbox, maxZoom);
    if (!archive || !landing) return;
    // Zooms and bounds from the archive's header (read once, for MapLibre too).
    void buildingExtent(archive).then((e) => {
      if (!e || buildings.get(imageId)?.url !== archive) return;
      warmBuildingTiles(archive, landingTiles(landing, { tileSize: 512, minZoom: e.minzoom, maxZoom: e.maxzoom, bounds: e.bounds }));
    });
  }
  // Credits sit behind the (i) button until clicked. The basemap's own
  // credit comes from its style; the shown images' providers and licences
  // are added while they are selected (most imagery is CC BY).
  let attribution: AttributionControl | null = null;
  let credit = '\u0000';
  function setAttribution(extra: string[]): void {
    if (extra.join() === credit) return; // re-selecting the same image: leave it as the user had it
    credit = extra.join();
    if (attribution) map.removeControl(attribution);
    attribution = new AttributionControl({ compact: true, customAttribution: extra });
    map.addControl(attribution, 'bottom-right');
    collapseAttribution();
  }
  // MapLibre opens a compact control on wide maps at first; close it.
  const collapseAttribution = () =>
    map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
  setAttribution([]);
  // MapLibre re-opens it as the style and sources arrive; keep it closed
  // until the map first settles, after which only the user toggles it.
  map.on('styledata', collapseAttribution);
  map.once('idle', () => {
    collapseAttribution();
    map.off('styledata', collapseAttribution);
  });
  // A globe when zoomed out, so world views aren't stretched at the poles;
  // MapLibre blends into flat Web Mercator as you zoom in (by about z12).
  // Set as soon as the style arrives, before the first frame is drawn.
  // Point labels turn with the globe, like writing on it; once the map is
  // flat (zoom 6) they stand upright again, as usual for a rotated map.
  // A zoom step in the style, not a setLayoutProperty on crossing zoom 6:
  // any layout change reloads the basemap and empties its tile cache, so
  // zooming in past 6 and back out left the globe blank until its tiles
  // were fetched again.
  const LABEL_ROTATION: ExpressionSpecification = ['step', ['zoom'], 'map', 6, 'viewport'];
  map.once('style.load', () => {
    map.setProjection({ type: 'globe' });
    shadeGlobe(map);
    // Only a trace of MapLibre's atmosphere at the globe's edge (globe-shade
    // below gives the depth), gone by the time it flattens. The sky shows
    // only over a steeply tilted 3D map (terrain.ts): a pale one, with the
    // far ground fading into haze, in place of the page's dark blue.
    map.setSky({
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.12, 5, 0.12, 7, 0],
      'sky-color': '#cfe0ec', 'horizon-color': '#eef1f2', 'fog-color': '#eef1f2',
      'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.75,
    });
    // Positron's sea, a touch bluer and lighter.
    if (map.getLayer('water')) map.setPaintProperty('water', 'fill-color', WATER);
    // Until the first tiles have drawn, the globe is only the background
    // layer, which in Positron is the land colour: a white disc. Show it as
    // sea instead, and switch back as soon as the first basemap tile arrives:
    // land is that background showing through, so waiting any longer leaves
    // the tiles' borders and coastlines drawn over sea-coloured land.
    const land = map.getLayer('background') && map.getPaintProperty('background', 'background-color');
    if (map.getLayer('water') && land) {
      map.setPaintProperty('background', 'background-color', WATER);
      const firstTile = (e: MapSourceDataEvent) => {
        if (e.sourceId !== 'openmaptiles' || !e.tile) return;
        map.off('sourcedata', firstTile);
        map.setPaintProperty('background', 'background-color', land);
      };
      map.on('sourcedata', firstTile);
    }
    // Draw basemap labels and icons on the surface rather than upright in
    // the screen: on the globe they curve and foreshorten with the Earth
    // towards its edge instead of floating over it. Flat and unpitched (all
    // zooms where the globe has blended into Mercator) this looks the same.
    for (const l of map.getStyle().layers) {
      if (l.type !== 'symbol') continue;
      map.setLayoutProperty(l.id, 'text-pitch-alignment', 'map');
      map.setLayoutProperty(l.id, 'icon-pitch-alignment', 'map');
      if (l.layout?.['symbol-placement'] && l.layout['symbol-placement'] !== 'point') continue;
      map.setLayoutProperty(l.id, 'text-rotation-alignment', LABEL_ROTATION);
      const globe = globeTextSize(l.layout?.['text-size'], l.minzoom ?? 0);
      if (globe) {
        map.setLayoutProperty(l.id, 'text-size', globe.size);
        if (l.paint?.['text-opacity'] == null) map.setPaintProperty(l.id, 'text-opacity', globe.opacity);
      }
      if (SOFT_LABELS.test(l.id)) {
        map.setPaintProperty(l.id, 'text-color', SOFT_LABEL_COLOR);
        map.setLayoutProperty(l.id, 'text-font', REGULAR_FONT);
      }
    }
  });
  let hoverIds: string[] = [];
  /** The selected images on the map, bottom to top. */
  interface Shown { f: Footprint; source: string; thumb: string | null; covered: boolean; outgoing?: Shown }
  const shown = new Map<string, Shown>();
  let seq = 0;
  /** Selected captures drawn as one mosaic, by tile URL. */
  interface MosaicShown { source: string; members: Set<string>; minzoom: number }
  const mosaics = new Map<string, MosaicShown>();
  const mosaicOf = (id: string) => [...mosaics.values()].find((m) => m.members.has(id));
  /** Where an image's tiles come from at this zoom: its mosaic's from the mosaic's minzoom in. */
  const tilesOf = (s: Shown) => {
    const m = mosaicOf(s.f.id);
    return m && map.getZoom() >= m.minzoom ? m.source : s.source;
  };

  // A source can be gone by the time an event about it arrives (quick
  // switching removes old previews); MapLibre throws if asked about it.
  const loaded = (id: string | null) => !!id && !!map.getSource(id) && map.isSourceLoaded(id);
  const firstSymbol = () => map.getStyle().layers.find((l) => l.type === 'symbol')?.id;

  // A placeholder's edge pixels blend image and nodata into a dark rim that
  // sticks out past the sharp tiles, so it shows only until they have loaded.
  function syncThumbs(): void {
    for (const s of shown.values()) {
      if (!s.thumb || !map.getLayer(s.thumb)) continue;
      const tilesReady = map.getZoom() >= PREVIEW_MIN_ZOOM && loaded(tilesOf(s));
      const visibility = tilesReady ? 'none' : 'visible';
      if (map.getLayoutProperty(s.thumb, 'visibility') !== visibility) map.setLayoutProperty(s.thumb, 'visibility', visibility);
    }
  }
  map.on('idle', syncThumbs);
  map.on('sourcedata', (e) => {
    if (e.sourceId?.startsWith('preview-') || e.sourceId?.startsWith('mosaic-')) syncThumbs();
  });

  // On 'style.load' rather than 'load': the latter waits until the basemap
  // has finished drawing, which held the footprints back by a second.
  const ready = new Promise<void>((resolve) =>
    map.once('style.load', () => {
      // Read from the archive's copy in R2 (archives.ts), beginning with the
      // bytes the page's inline script has already asked for.
      useEarlyReads(FOOTPRINTS_PMTILES, pageReads());
      map.addSource('footprints', {
        type: 'vector',
        // Straight to the tiles, with the archive's zooms given here (no
        // TileJSON to wait for).
        tiles: [archiveTileUrl(FOOTPRINTS_PMTILES)],
        minzoom: 0,
        maxzoom: FOOTPRINT_MAX_ZOOM,
        attribution: 'Footprints: <a href="https://openaerialmap.org" target="_blank" rel="noopener">OpenAerialMap</a>',
        promoteId: { [FOOTPRINT_LAYER]: '_id' },
      });

      // Layer order, bottom to top: footprint outlines and dots, the
      // placeholder and previews, the hovered outline, basemap labels.
      // Outlines sit under the imagery so neighbours don't draw lines across
      // the selected image; the selected image itself gets no outline, since
      // its own edge shows where it is (and rectangles never match it).
      const fp = { source: 'footprints', 'source-layer': FOOTPRINT_LAYER } as const;
      const hover = ['boolean', ['feature-state', 'hover'], false] as ExpressionSpecification;
      // Imagery is added later, under the first symbol layer (fp-dot).
      const below = firstSymbol();
      // Invisible and unfiltered: lets the list say how many images the filters hide.
      map.addLayer({ id: 'fp-all', type: 'fill', ...fp, paint: { 'fill-opacity': 0 } }, below);
      // Transparent: for hit-testing and the list query. Any tint here stacks
      // across overlapping footprints and veils the imagery.
      map.addLayer({ id: 'fp-fill', type: 'fill', ...fp, paint: { 'fill-color': LINE, 'fill-opacity': 0 } }, below);
      map.addLayer(
        { id: 'fp-line', type: 'line', ...fp, paint: { 'line-color': LINE, 'line-width': ['case', hover, 2.5, 1], 'line-opacity': lineOpacity([]) } },
        below,
      );
      // True outlines traced from each prefetched placeholder; the image's
      // rectangle in fp-line hides then (feature-state "shaped").
      map.addSource('shapes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, promoteId: '_id' });
      map.addLayer(
        { id: 'shape-line', type: 'line', source: 'shapes', paint: { 'line-color': LINE, 'line-width': ['case', hover, 2.5, 1], 'line-opacity': shapeOpacity([]) } },
        below,
      );
      map.addImage('dot', dotImage(), { sdf: true, pixelRatio: 2 });
      map.addLayer(
        {
          id: 'fp-dot',
          type: 'symbol',
          ...fp,
          layout: { 'icon-image': 'dot', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-pitch-alignment': 'map' },
          paint: {
            'icon-color': ['case', hover, ACCENT, LINE],
            'icon-opacity': ['case', ['!', ['boolean', ['feature-state', 'small'], false]], 0, DUP, 0, hover, 1, 0.55],
          },
        },
        below,
      );
      resolve();
    }),
  );

  function setFilters(f: Filters): void {
    const filter = footprintFilter(f);
    for (const id of ['fp-fill', 'fp-line', 'fp-dot', 'shape-line']) map.setFilter(id, filter);
  }

  function dropLayers(s: { source: string; thumb: string | null }): void {
    for (const id of [s.thumb, s.source]) {
      if (!id) continue;
      if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(id)) map.removeSource(id);
    }
  }

  function imageCredit(f: Footprint): string {
    const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const licence = f.license ? ` (${esc(f.license)})` : '';
    return `Imagery © ${esc(f.provider)}${licence}`;
  }
  function updateCredits(): void {
    setAttribution([...new Set([...shown.values()].map((s) => imageCredit(s.f)))]);
  }

  // A selected image's outline is hidden only once its image is on screen
  // (placeholder or tiles): hidden on click, it left an empty gap of about a
  // second while the preview was fetched and cleaned. An image that never
  // draws (an empty or damaged file) keeps its outline.
  let outlinesFor = '\u0000';
  function setOutlines(): void {
    const ids = withTiled([...shown.values()].filter((s) => s.covered).map((s) => s.f.id));
    if (ids.join('\n') === outlinesFor) return;
    outlinesFor = ids.join('\n');
    map.setPaintProperty('fp-line', 'line-opacity', lineOpacity(ids));
    map.setPaintProperty('shape-line', 'line-opacity', shapeOpacity(ids));
  }
  map.on('sourcedata', (e) => {
    let changed = false;
    for (const s of shown.values()) {
      if (s.covered) continue;
      const thumbUp = !!s.thumb && e.sourceId === s.thumb && map.isSourceLoaded(s.thumb);
      // Below PREVIEW_MIN_ZOOM the tile source has nothing to load, so "loaded" means nothing.
      const tilesUp = e.sourceId === tilesOf(s) && map.getZoom() >= PREVIEW_MIN_ZOOM && loaded(tilesOf(s));
      if (thumbUp || tilesUp) changed = s.covered = true;
    }
    if (changed) setOutlines();
  });

  /**
   * Layer order, per selected image from the bottom of the stack: its
   * placeholder, its tiles, the tiles it is replacing (a new stretch) until
   * they go, then its buildings. So each image's buildings are clamped to it:
   * an image higher up covers the buildings of those under it where they
   * overlap, and shows them only through its own nodata. Buildings of an
   * image whose tiles aren't on the map yet go on top until they are.
   */
  function restack(): void {
    const top = firstSymbol();
    const move = (id: string | null | undefined) => {
      if (id && map.getLayer(id)) map.moveLayer(id, top);
    };
    const placed = new Set<string>();
    // A mosaic goes just above its last member's own layers, and its
    // members' buildings above it.
    const last = new Map<MosaicShown, Shown>();
    for (const s of shown.values()) {
      const m = mosaicOf(s.f.id);
      if (m) last.set(m, s);
    }
    const moveBuildings = (s: Shown) => {
      const b = buildings.get(s.f.id);
      if (b) buildingLayers(b.source).forEach(move);
      placed.add(s.f.id);
    };
    for (const s of shown.values()) {
      move(s.thumb);
      move(s.source);
      move(s.outgoing?.thumb);
      move(s.outgoing?.source);
      const m = mosaicOf(s.f.id);
      if (!m) moveBuildings(s);
      else if (last.get(m) === s) {
        move(m.source);
        for (const t of shown.values()) if (m.members.has(t.f.id)) moveBuildings(t);
      }
    }
    for (const [id, b] of buildings) if (!placed.has(id)) buildingLayers(b.source).forEach(move);
  }

  /**
   * Show an image on top of the others (or show it again, with a new
   * stretch). Its tiles go in a new source, with its placeholder just under
   * them; what it replaces (its own earlier source, and any image not in
   * `keep`) stays until the placeholder or the new tiles are on screen, so
   * switching images never shows a blank frame.
   */
  function showImage(f: Footprint, opts: { bbox?: Bbox; nodata?: boolean } = {}, keep?: string[]): void {
    const old = shown.get(f.id);
    const id = `preview-${++seq}`;
    const lat = opts.bbox ? (opts.bbox[1] + opts.bbox[3]) / 2 : map.getCenter().lat;
    map.addSource(id, {
      type: 'raster',
      tiles: [cleaned(tileUrl(f, opts.nodata ?? true))],
      tileSize: 256,
      minzoom: PREVIEW_MIN_ZOOM,
      maxzoom: nativeZoom(f.gsd, lat),
      ...(opts.bbox ? { bounds: opts.bbox } : {}),
    });
    map.addLayer({ id, type: 'raster', source: id }, firstSymbol());
    const mosaic = mosaicOf(f.id);
    if (mosaic) map.setLayerZoomRange(id, 0, mosaic.minzoom);
    // A new image goes on top; the same image again (a new stretch) keeps
    // its place in the stack, just under its old layers until they go, and
    // stays covered.
    const next: Shown = { f, source: id, thumb: null, covered: !!old?.covered, outgoing: old };
    const stale = keep ? [...shown.values()].filter((s) => s !== old && !keep.includes(s.f.id)) : [];
    for (const s of stale) shown.delete(s.f.id);
    shown.set(f.id, next); // a Map keeps an existing key's position
    if (old) stale.push(old);
    if (opts.bbox) setPlaceholder(f, opts.bbox, opts.nodata ?? true);
    restack();
    if (stale.length) retireWhenCovered(stale, next);
    updateCredits();
    setOutlines();
    syncThumbs();
  }

  /** Take every image not in `keep` off the map at once. */
  function hideImages(keep: string[]): void {
    for (const [id, s] of shown) {
      if (keep.includes(id)) continue;
      shown.delete(id);
      dropLayers(s);
    }
    updateCredits();
    setOutlines();
  }

  function retireWhenCovered(stale: Shown[], next: Shown): void {
    const done = () => {
      map.off('sourcedata', check);
      clearTimeout(timer);
      // A visibility event can fire while MapLibre iterates its sources.
      // Let that update finish before deleting the retired sources.
      queueMicrotask(() => stale.forEach(dropLayers));
      if (next.outgoing && stale.includes(next.outgoing)) next.outgoing = undefined;
    };
    const check = (e: { sourceId?: string }) => {
      if (shown.get(next.f.id) !== next) return done(); // superseded by a later click
      const thumbUp = !!next.thumb && e.sourceId === next.thumb && map.isSourceLoaded(next.thumb);
      const tilesUp = e.sourceId === next.source && loaded(next.source);
      if (thumbUp || tilesUp) done();
    };
    map.on('sourcedata', check);
    const timer = setTimeout(done, 2000);
  }

  // ---------- detected buildings ----------
  // Drawn over their own image (see restack), under the labels: a light fill
  // so the roofs show through, and a magenta outline, a colour imagery
  // almost never has. One source per selected image that has buildings.
  const BUILDING = '#ff1fd2';
  const buildings = new Map<string, { url: string; source: string }>(); // image id -> archive URL, source
  let buildingsVisible = true;
  const buildingLayers = (source: string) => [`${source}-coverage`, `${source}-fill`, `${source}-line`];
  function setBuildings(imageId: string, archive: string | null): void {
    const old = buildings.get(imageId);
    if ((old?.url ?? null) === archive) return;
    if (old) {
      for (const id of buildingLayers(old.source)) if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(old.source)) map.removeSource(old.source);
      buildings.delete(imageId);
    }
    if (!archive) return;
    const id = `bld-${++seq}`;
    const [coverage, fill, line] = buildingLayers(id);
    buildings.set(imageId, { url: archive, source: id });
    const layout = { visibility: buildingsVisible ? 'visible' : 'none' } as const;
    // Read from the PMTiles archive itself (archives.ts). Its TileJSON
    // gives the archive's own zooms; MapLibre overzooms past its last.
    map.addSource(id, { type: 'vector', url: archiveSourceUrl(archive) });
    const source = map.getSource<VectorTileSource>(id)!;
    // Older archives only contain building outlines. Reuse the metadata
    // MapLibre fetched to add the overview layer where it is available.
    source.once('data', () => {
      if (map.getSource(id) !== source || !source.vectorLayerIds?.includes('coverage') || !map.getLayer(fill)) return;
      map.addLayer({
        id: coverage,
        type: 'fill',
        source: id,
        'source-layer': 'coverage',
        layout: { visibility: buildingsVisible ? 'visible' : 'none' },
        paint: {
          'fill-color': BUILDING,
          'fill-antialias': false,
          // Sparse detections can round to a fraction of zero in occupied cells.
          'fill-opacity': ['interpolate', ['linear'], ['number', ['get', 'frac'], 0], 0, 0.25, 0.02, 0.6, 0.15, 0.85],
        },
      }, fill);
    });
    const src = { source: id, 'source-layer': 'buildings' } as const;
    map.addLayer({ id: fill, type: 'fill', ...src, layout, paint: { 'fill-color': BUILDING, 'fill-opacity': 0.18 } }, firstSymbol());
    map.addLayer(
      {
        id: line,
        type: 'line',
        ...src,
        layout,
        paint: { 'line-color': BUILDING, 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 0.6, 18, 2] },
      },
      firstSymbol(),
    );
    restack();
  }
  function setBuildingsVisible(visible: boolean): void {
    buildingsVisible = visible;
    for (const { source } of buildings.values())
      for (const id of buildingLayers(source)) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  }

  function setMosaics(list: Array<{ tiles: string; bounds: Bbox; minzoom: number; maxzoom: number; members: string[] }>): void {
    const wanted = new Set(list.map((m) => m.tiles));
    for (const [tiles, m] of mosaics) {
      if (wanted.has(tiles)) continue;
      mosaics.delete(tiles);
      if (map.getLayer(m.source)) map.removeLayer(m.source);
      if (map.getSource(m.source)) map.removeSource(m.source);
    }
    for (const m of list) {
      const have = mosaics.get(m.tiles);
      if (have) {
        have.members = new Set(m.members);
        continue;
      }
      const id = `mosaic-${++seq}`;
      map.addSource(id, {
        type: 'raster',
        tiles: [cleaned(m.tiles)],
        tileSize: 256,
        minzoom: m.minzoom,
        maxzoom: m.maxzoom,
        bounds: m.bounds,
      });
      map.addLayer({ id, type: 'raster', source: id, minzoom: m.minzoom }, firstSymbol());
      mosaics.set(m.tiles, { source: id, members: new Set(m.members), minzoom: m.minzoom });
    }
    // Members' own tiles only below the mosaic's zooms; the rest at all.
    for (const s of shown.values()) {
      for (const id of [s.source, s.outgoing?.source]) {
        if (id && map.getLayer(id)) map.setLayerZoomRange(id, 0, mosaicOf(s.f.id)?.minzoom ?? 24);
      }
    }
    restack();
    syncThumbs();
  }

  /** A 512 px whole-image render, warped to Web Mercator so it fits the bbox. */
  /** Listed capture id -> the tile whose placeholder is the capture's picture. */
  const pictureHolder = new Map<string, string>();
  function setPlaceholder(f: Footprint, bbox: Bbox, nodata: boolean): void {
    const s = shown.get(f.id);
    if (!s) return;
    // A listed capture has one placeholder, its whole picture (made with the
    // list, already clean), held by one of its tiles; the others have none.
    const tiled = tiledOf(f);
    if (tiled?.picture) {
      const holder = pictureHolder.get(tiled.id);
      if (holder && holder !== f.id && shown.get(holder)?.thumb) return;
      pictureHolder.set(tiled.id, f.id);
      bbox = tiled.picture;
    }
    const [w, south, e, n] = bbox;
    const url = tiled?.picture ? new URL(`tiled/${tiled.id}.webp`, document.baseURI).href : cleaned(previewUrl(f, 512, true, nodata));
    const coordinates: [[number, number], [number, number], [number, number], [number, number]] = [[w, n], [e, n], [e, south], [w, south]];
    const existing = s.thumb && map.getSource(s.thumb);
    if (existing) {
      (existing as unknown as { updateImage(o: { url: string; coordinates: number[][] }): void }).updateImage({ url, coordinates });
    } else {
      s.thumb = `thumb-${++seq}`;
      map.addSource(s.thumb, { type: 'image', url, coordinates });
      map.addLayer({ id: s.thumb, type: 'raster', source: s.thumb, paint: { 'raster-fade-duration': 0 } }, s.source);
    }
    syncThumbs();
  }

  function setHover(ids: string | string[] | null): void {
    const next = withTiled(ids === null ? [] : typeof ids === 'string' ? [ids] : ids);
    if (next.join('\n') === hoverIds.join('\n')) return;
    const target = { source: 'footprints', sourceLayer: FOOTPRINT_LAYER };
    for (const id of hoverIds) {
      map.setFeatureState({ ...target, id }, { hover: false });
      map.setFeatureState({ source: 'shapes', id }, { hover: false });
    }
    hoverIds = next;
    for (const id of next) {
      map.setFeatureState({ ...target, id }, { hover: true });
      map.setFeatureState({ source: 'shapes', id }, { hover: true });
    }
  }

  // Every traced outline so far, whatever the view: the source only grows,
  // so panning never rebuilds it. New outlines are batched, and each image's
  // rectangle is hidden only once the source has its outline, so the two
  // never both vanish (or both show) for a frame.
  const shapeFeatures: GeoJSON.Feature[] = [];
  let pendingShapes: string[] = [];
  let flushTimer = 0;
  // ---------- listed tiled captures ----------
  // Their tiles keep their hit areas (a click on any selects the capture)
  // but draw no box or dot (as duplicates do); the capture's own outline,
  // traced from its pixels when the list was built, is a shape of its own.
  const tiledShapeOf = new Map<string, string>(); // tile id -> shape id
  let excludedTiles: string[] = []; // drawn as nothing at all
  /** These ids and the outlines of the listed captures they are tiles of. */
  function withTiled(ids: string[]): string[] {
    const extra = ids.map((id) => tiledShapeOf.get(id)).filter((id): id is string => !!id && !ids.includes(id));
    return extra.length ? [...ids, ...new Set(extra)] : ids;
  }
  function setTiled(list: TiledCapture[], excluded: string[]): void {
    excludedTiles = excluded;
    for (const c of list) {
      const id = `tiled:${c.id}`;
      for (const m of c.members) tiledShapeOf.set(m, id);
      const properties = { _id: id, collection: 'openaerialmap', platform: 'satellite', acquisition_end: c.date, gsd: c.gsd };
      shapeFeatures.push({ type: 'Feature', properties, geometry: { type: 'MultiPolygon', coordinates: c.outline } });
    }
    setDuplicates(dupGiven);
    if (!flushTimer) flushTimer = window.setTimeout(flushShapes, 0);
  }

  function addShape(f: Footprint, geometry: GeoJSON.Polygon): void {
    // The properties footprintFilter reads, so filters apply to outlines too.
    const properties = { _id: f.id, collection: f.collection, platform: f.platform, acquisition_end: f.date, gsd: f.gsd, license: f.license };
    shapeFeatures.push({ type: 'Feature', properties, geometry });
    pendingShapes.push(f.id);
    if (!flushTimer) flushTimer = window.setTimeout(flushShapes, 300);
  }
  function flushShapes(): void {
    flushTimer = 0;
    const ids = pendingShapes;
    pendingShapes = [];
    const src = map.getSource('shapes') as unknown as { setData(d: GeoJSON.FeatureCollection): void } | undefined;
    if (!src) return;
    src.setData({ type: 'FeatureCollection', features: shapeFeatures });
    const onLoad = (e: { sourceId?: string; isSourceLoaded?: boolean }) => {
      if (e.sourceId !== 'shapes' || !map.isSourceLoaded('shapes')) return;
      map.off('sourcedata', onLoad);
      const target = { source: 'footprints', sourceLayer: FOOTPRINT_LAYER };
      for (const id of ids) {
        map.setFeatureState({ ...target, id }, { shaped: true });
        if (dupIds.has(id)) map.setFeatureState({ source: 'shapes', id }, { dup: true });
      }
      for (const id of hoverIds) map.setFeatureState({ source: 'shapes', id }, { hover: true });
    };
    map.on('sourcedata', onLoad);
  }

  // Second copies of a scene (see dedupe) keep their hit area, which the list
  // de-duplicates anyway, but draw nothing, so each scene has one outline.
  let dupIds = new Set<string>();
  let dupGiven: string[] = [];
  function setDuplicates(ids: string[]): void {
    dupGiven = ids;
    const next = new Set([...ids, ...tiledShapeOf.keys(), ...excludedTiles]);
    const target = { source: 'footprints', sourceLayer: FOOTPRINT_LAYER };
    for (const id of dupIds)
      if (!next.has(id)) {
        map.setFeatureState({ ...target, id }, { dup: false });
        map.setFeatureState({ source: 'shapes', id }, { dup: false });
      }
    for (const id of next)
      if (!dupIds.has(id)) {
        map.setFeatureState({ ...target, id }, { dup: true });
        map.setFeatureState({ source: 'shapes', id }, { dup: true });
      }
    dupIds = next;
  }

  function visibleFootprints(): MapGeoJSONFeature[] {
    return map.queryRenderedFeatures({ layers: ['fp-fill'] });
  }

  function countVisibleFootprints(): number {
    return new Set(map.queryRenderedFeatures({ layers: ['fp-all'] }).map((f) => f.properties._id)).size;
  }

  function footprintsAt([x, y]: [number, number]): { exact: MapGeoJSONFeature[]; near: MapGeoJSONFeature[] } {
    const exact = map.queryRenderedFeatures([x, y], { layers: ['fp-fill'] });
    // Dots get a few pixels of slop; hidden ones (big footprints) don't count.
    const r = 6;
    const near = map
      .queryRenderedFeatures([[x - r, y - r], [x + r, y + r]], { layers: ['fp-dot'] })
      .filter((f) => smallIds.has(String(f.properties._id)));
    return { exact, near };
  }

  /**
   * Which footprints are small on screen (feature-state "small", which shows
   * their dot). It depends on zoom alone, from each footprint's size on the
   * ground, and covers every loaded footprint, not just those in view: so
   * panning never changes it, and footprints arriving at the edge (or over
   * the globe's horizon) already have their dot. Updated as zoom changes
   * and as footprint tiles load.
   */
  const extents = new Map<string, Bbox>(); // footprint id -> lon/lat bbox, merged across tiles
  let smallIds = new Set<string>();
  let smallAtZoom = NaN;
  function collectExtents(): void {
    for (const f of map.querySourceFeatures('footprints', { sourceLayer: FOOTPRINT_LAYER })) {
      const id = String(f.properties._id);
      const b = geometryBbox(f.geometry, extents.get(id));
      if (b) extents.set(id, b);
      noteOutline(id, f.geometry, (f as { tile?: { z: number } }).tile?.z ?? Math.floor(map.getZoom()));
    }
  }

  // ---------- the source's own outlines ----------
  // Vantor, Planet and recent OAM uploads (STAC "oam:footprint_source":
  // "mask") publish the image's real outline, and the tiles carry it
  // (simplified at low zooms). Older OAM uploads publish only the bounding
  // box. A bounding box, and every piece the tiling cuts it into, has only
  // (near-)horizontal and vertical edges; a real outline doesn't. Compared with the
  // outline traced from the placeholder, it matched at 0.96-0.98 overlap
  // (Vantor, recent OAM) and 0.99-1.0 (Planet), the traced one ~3% larger.
  const outlined = new Set<string>();
  // Each image's biggest piece seen, for its area once it is known whole.
  const pieces = new Map<string, { area: number; bbox: Bbox; rings: number[][][] }>();
  function noteOutline(id: string, g: GeoJSON.Geometry, z: number): void {
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    // One step of the tile's coordinate grid (4096 across), in degrees.
    const step = 360 / 2 ** Math.min(z, FOOTPRINT_MAX_ZOOM) / 4096;
    for (const rings of polys) {
      if (!outlined.has(id) && rings.some((r) => slanted(r, step))) outlined.add(id);
      const area = ringsArea(rings);
      const bbox = geometryBbox({ type: 'Polygon', coordinates: rings });
      if (bbox && area > (pieces.get(id)?.area ?? 0)) pieces.set(id, { area, bbox, rings });
    }
  }
  /** Whether the source gives this image's real outline, not its bounding box. */
  function hasOutline(id: string): boolean {
    return outlined.has(id);
  }
  /**
   * Ground area in m² of the source's outline, when it has one and a tile
   * held all of it: its piece spans the image's exact bounding box (to within
   * 1%), so the tiling didn't cut it.
   */
  function outlineArea(id: string, exact: Bbox | undefined): number | undefined {
    const p = pieces.get(id);
    if (!outlined.has(id) || !p || !exact) return undefined;
    const [w, s, e, n] = exact;
    const tw = (e - w) * 0.01;
    const th = (n - s) * 0.01;
    if (p.bbox[0] > w + tw || p.bbox[2] < e - tw || p.bbox[1] > s + th || p.bbox[3] < n - th) return undefined;
    const mid = (((s + n) / 2) * Math.PI) / 180;
    return p.area * 111_320 * Math.cos(mid) * 110_574;
  }
  function updateSmall(force = false): void {
    const z = map.getZoom();
    if (!force && z === smallAtZoom) return;
    smallAtZoom = z;
    // Equator length in px: the globe is about 144 * 2^z px across
    // (measured), so pi times that. Flat Mercator (512 * 2^z) takes over
    // only at zooms where footprints are far bigger than a dot anyway.
    const worldPx = Math.PI * 144 * 2 ** z;
    const next = new Set<string>();
    for (const [id, [w, s, e, n]] of extents) {
      const ground = Math.max((e - w) * Math.cos((((s + n) / 2) * Math.PI) / 180), n - s);
      if ((ground / 360) * worldPx < DOT_BELOW_PX) next.add(id);
    }
    const target = { source: 'footprints', sourceLayer: FOOTPRINT_LAYER };
    for (const id of smallIds) if (!next.has(id)) map.setFeatureState({ ...target, id }, { small: false });
    for (const id of next) if (!smallIds.has(id)) map.setFeatureState({ ...target, id }, { small: true });
    smallIds = next;
  }
  let tilesPending = 0;
  map.on('sourcedata', (e) => {
    if (e.sourceId !== 'footprints' || !e.tile || tilesPending) return;
    // Batch a burst of tile loads into one pass.
    tilesPending = requestAnimationFrame(() => {
      tilesPending = 0;
      collectExtents();
      updateSmall(true);
    });
  });
  map.on('zoom', () => updateSmall());

  /**
   * Fetch the tiles `f` would show in the current view, into the browser's
   * HTTP cache (TiTiler sends max-age=3600), so switching to it draws them
   * from cache. Same URLs as the tile source, at the zoom MapLibre would
   * pick for a 256 px raster source; at most `max` tiles.
   */
  const warmed = new Set<string>();
  function warmTiles(f: Footprint, bbox: Bbox | undefined, nodata: boolean, max = 12): void {
    const zoom = map.getZoom();
    if (zoom < PREVIEW_MIN_ZOOM || !bbox) return;
    const b = map.getBounds();
    const w = Math.max(b.getWest(), bbox[0]);
    const e = Math.min(b.getEast(), bbox[2]);
    const s = Math.max(b.getSouth(), bbox[1]);
    const n = Math.min(b.getNorth(), bbox[3]);
    if (w >= e || s >= n) return;
    const z = Math.min(Math.round(zoom + 1), nativeZoom(f.gsd, (s + n) / 2));
    const x = (lon: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
    const y = (lat: number) => {
      const r = (lat * Math.PI) / 180;
      return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
    };
    // Centre outwards, so a capped set covers the middle of the view.
    const cx = (x(w) + x(e)) / 2;
    const cy = (y(n) + y(s)) / 2;
    const tiles: Array<[number, number]> = [];
    for (let tx = x(w); tx <= x(e); tx++) for (let ty = y(n); ty <= y(s); ty++) tiles.push([tx, ty]);
    tiles.sort((a, c) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(c[0] - cx, c[1] - cy));
    const template = tileUrl(f, nodata);
    for (const [tx, ty] of tiles.slice(0, max)) {
      const url = template.replace('{z}', String(z)).replace('{x}', String(tx)).replace('{y}', String(ty));
      if (warmed.has(url)) continue;
      warmed.add(url);
      titilerFetch(url).catch(() => warmed.delete(url));
    }
  }

  return {
    map,
    ready,
    preconnectBasemap,
    warmBasemap,
    warmBuildings,
    warmImagery,
    warmTiles,
    setFilters,
    setPlaceholder,
    setHover,
    setDuplicates,
    addShape,
    hasOutline,
    outlineArea,
    visibleFootprints,
    countVisibleFootprints,
    footprintsAt,
    previewLoaded: () => [...shown.values()].every((s) => loaded(tilesOf(s))),
    showImage,
    hideImages,
    setBuildings,
    setBuildingsVisible,
    setMosaics,
    setTiled,
  };
}

/** Outlines stay visible while browsing; with an image selected the others
 * fade so they don't draw over it, except the one under the pointer. */
const DUP = ['boolean', ['feature-state', 'dup'], false] as ExpressionSpecification;

// ---------- labels written on the globe ----------
// A label printed on the Earth shrinks with it as you zoom out. Positron's
// labels barely do (countries 9 -> 17 px over three levels), so on the whole
// globe they hover at a fixed size over a shrinking Earth. Here each label
// keeps the style's size from where it first appears upwards, and below that
// halves per level with the globe, fading out once too small to read. They
// never grow past the style: this is a map of imagery, not of names (a
// version that let them grow up to 1.5x made the globe a map of country
// names). Place names are also softened (see SOFT_LABELS).
const GLOBE_LABEL_UNTIL = 7; // only labels that appear on the globe
// Place names, softened from Positron's black (bold for countries and
// capitals) to dark grey regular, so the imagery leads. Size still ranks them.
const SOFT_LABEL_COLOR = '#6b6b6b';
const SOFT_LABELS = /^label_(country|city|town|village|other)/;

/** text-size: a number, or a zoom interpolation of numbers. */
function sizeAt(size: unknown, z: number): number | null {
  if (typeof size === 'number') return size;
  if (!Array.isArray(size) || size[0] !== 'interpolate' || !Array.isArray(size[2]) || size[2][0] !== 'zoom') return null;
  const base = size[1][0] === 'exponential' ? (size[1][1] as number) : 1;
  const stops = size.slice(3) as number[];
  if (stops.some((v) => typeof v !== 'number')) return null; // data-driven
  if (z <= stops[0]) return stops[1];
  for (let i = 0; i + 2 < stops.length; i += 2) {
    const [z0, v0, z1, v1] = [stops[i], stops[i + 1], stops[i + 2], stops[i + 3]];
    if (z > z1) continue;
    const t = base === 1 ? (z - z0) / (z1 - z0) : (base ** (z - z0) - 1) / (base ** (z1 - z0) - 1);
    return v0 + t * (v1 - v0);
  }
  return stops[stops.length - 1];
}

const LEGIBLE = 7; // px: smaller labels fade out

function globeTextSize(size: unknown, minzoom: number): { size: ExpressionSpecification; opacity: ExpressionSpecification } | null {
  const stops = Array.isArray(size) ? (size.slice(3) as number[]) : [];
  const first = Array.isArray(size) ? Math.max(minzoom, stops[0]) : minzoom;
  if (first >= GLOBE_LABEL_UNTIL) return null;
  const start = sizeAt(size, first);
  if (start == null) return null;
  // Doubling per level up to where it appears, then the style's own size. Sampled every quarter level (exponential base 2
  // between samples is exact for the doubling part).
  const out: number[] = [];
  for (let z = first - 4; z <= 16; z += 0.25) out.push(z, Math.min(start * 2 ** (z - first), sizeAt(size, z)!));
  const legible = first - Math.log2(start / LEGIBLE); // where it shrinks to LEGIBLE
  return {
    size: ['interpolate', ['exponential', 2], ['zoom'], ...out] as ExpressionSpecification,
    opacity: ['interpolate', ['linear'], ['zoom'], legible - 0.4, 0, legible, 1],
  };
}

const SHAPED = ['boolean', ['feature-state', 'shaped'], false] as ExpressionSpecification;
const HOVER = ['boolean', ['feature-state', 'hover'], false] as ExpressionSpecification;

/** All outlines sit under the imagery; the selected images (once drawn) have none. */
function shapeOpacity(selectedIds: string[]): ExpressionSpecification {
  if (!selectedIds.length) return ['case', DUP, 0, HOVER, 1, 0.8];
  return ['case', DUP, 0, ['in', ['get', '_id'], ['literal', selectedIds]], 0, HOVER, 1, 0.4];
}

function lineOpacity(selectedIds: string[]): ExpressionSpecification {
  return ['case', DUP, 0, SHAPED, 0, shapeOpacity(selectedIds)];
}

/** Lng/lat extent of a (tile-clipped) geometry, merged into `into`. */
/**
 * A ring with an edge that is clearly neither horizontal nor vertical: more
 * than about 1° off (and more than a few steps of the tile's grid), and at
 * least 2% as long as the ring is across, so rounding doesn't count. Older OAM uploads' "bounding box" is the
 * file's projected rectangle, tilted by a fraction of a degree (0.07° for
 * "Msimbazi River Delta"), so exact checks would take it for an outline.
 */
function slanted(ring: number[][], step: number): boolean {
  const b = geometryBbox({ type: 'LineString', coordinates: ring });
  if (!b) return false;
  const minEdge = 0.02 * Math.hypot(b[2] - b[0], b[3] - b[1]);
  for (let i = 1; i < ring.length; i++) {
    const dx = Math.abs(ring[i][0] - ring[i - 1][0]);
    const dy = Math.abs(ring[i][1] - ring[i - 1][1]);
    const long = Math.max(dx, dy);
    // A few grid steps of drift are rounding, however short the edge
    // (a thin strip's rectangle, 43 steps tall, read as 2% off).
    if (long >= minEdge && Math.min(dx, dy) > Math.max(0.02 * long, 3 * step)) return true;
  }
  return false;
}

/** Area in square degrees (outer ring less holes); planar, fine at image scale. */
function ringsArea(rings: number[][][]): number {
  const one = (r: number[][]) => {
    let a = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
    return Math.abs(a) / 2;
  };
  return rings.reduce((sum, r, i) => sum + (i === 0 ? one(r) : -one(r)), 0);
}

function geometryBbox(g: GeoJSON.Geometry, into?: Bbox): Bbox | undefined {
  const b: Bbox = into ? [...into] : [Infinity, Infinity, -Infinity, -Infinity];
  const visit = (c: unknown): void => {
    if (typeof (c as number[])[0] === 'number') {
      const [x, y] = c as number[];
      if (x < b[0]) b[0] = x;
      if (y < b[1]) b[1] = y;
      if (x > b[2]) b[2] = x;
      if (y > b[3]) b[3] = y;
    } else for (const d of c as unknown[]) visit(d);
  };
  if ('coordinates' in g) visit(g.coordinates);
  return b[0] <= b[2] ? b : undefined;
}

export function fitTo(map: MlMap, bbox: LngLatBoundsLike, maxZoom = 18, eventData?: object, duration = 1200): void {
  // Already there (the image's exact bbox after a jump to it): no flight to
  // the same place, holding the list for nothing.
  const to = map.cameraForBounds(bbox, { padding: IMAGE_FIT_PADDING, maxZoom });
  if (to?.center && to.zoom !== undefined && !map.isMoving() && Math.abs(to.zoom - map.getZoom()) < 0.01 &&
      map.project(to.center).dist(map.project(map.getCenter())) < 1) duration = 0;
  map.fitBounds(bbox, { padding: IMAGE_FIT_PADDING, maxZoom, duration }, eventData);
}

function dotImage(): ImageData {
  const size = 14;
  const c = new OffscreenCanvas(size, size).getContext('2d')!;
  c.fillStyle = '#000';
  c.beginPath();
  c.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
  c.fill();
  return c.getImageData(0, 0, size, size);
}
