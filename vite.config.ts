import { countryData } from './country-data.mjs';
import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { compactBasemapTile } from './scripts/compact-basemap.mjs';
import { EDGE_TILES, FOOTPRINTS_PMTILES } from './src/app/oam';
import { globeZoomForSize } from './src/app/zoom';
import { STAC_URL, TITILER_URL } from './src/stac';

const shared = {
  // Relative asset URLs: the site is served from a sub-path
  // (angusmcb.com/aerial/ on GitHub Pages) and must work wherever it's put.
  base: './',
  // MapLibre (ESM build) and geotiff both start web workers from URLs relative
  // to their own modules; Vite's dependency pre-bundling breaks those URLs.
  optimizeDeps: { exclude: ['maplibre-gl', 'geotiff'] },
};

// Two builds (see package.json): the viewer with a deferred country worker and an inlined
// index.html, then the compare page (a benchmark, not tuned) next to it.
export default defineConfig(({ mode }) =>
  mode === 'compare'
    ? {
        ...shared,
        build: { emptyOutDir: false, rollupOptions: { input: { compare: resolve(import.meta.dirname, 'compare.html') } } },
      }
    : {
        ...shared,
        worker: { plugins: () => [countryData()] },
        plugins: [countryData(), basemapStyle(), earlyFetches(), inlineIntoHtml()],
        build: {
          // The entry script moves into index.html. Keep the worker beside
          // both so its import.meta.url relative path survives inlining.
          assetsDir: '',
          assetsInlineLimit: Number.MAX_SAFE_INTEGER,
          modulePreload: { polyfill: false }, // one script: nothing to preload
          rollupOptions: { input: { main: resolve(import.meta.dirname, 'index.html') } },
        },
      },
);

const OFM = 'https://tiles.openfreemap.org';
const EDGE_ORIGIN = new URL(EDGE_TILES).origin;
const COMPACT_BASEMAP_ASSET = /^basemap\/[\da-f]{20}\.bin$/;
// The first tiles MapLibre selects around Aerial's default center (46° E,
// 5° N), in request order at each zoom. Limit the preload to four requests.
const OPENING_TILES = [
  [[0, 0]],
  [[1, 0], [1, 1], [0, 0], [0, 1]],
  [[2, 1], [2, 2], [3, 1], [1, 1]],
  [[5, 3], [4, 3], [5, 4], [4, 4]],
];

/**
 * OpenFreeMap's Positron style, fetched once per build (or dev server).
 * Its vector source is replaced by the planet build current at that moment
 * (tiles under a versioned URL, cached by browsers for good and never
 * changed, so a returning visitor never sees tiles of two builds side by
 * side, as they could with the fixed "latest" URL). OpenFreeMap serves
 * unknown builds (including ones it has dropped) from its current data, so
 * this URL keeps working, but its tiles could then mix too: the Pages
 * workflow rebuilds weekly to move to each new build in good time.
 * Null if OpenFreeMap couldn't be reached.
 */
let basemap: Promise<StyleJson | null> | undefined;
interface StyleJson {
  sprite?: string;
  glyphs?: string;
  sources: Record<string, { tiles?: string[] }>;
  layers: { id: string; source?: string; layout?: Record<string, unknown> }[];
}

/**
 * Nothing from OpenFreeMap but tiles: no sprite (about 100 KB at 2x) and
 * no glyph files (one per font and 256 characters, fetched before any label
 * can draw). Labels are drawn by MapLibre from the system's sans-serif font:
 * without a glyphs URL it renders every character locally, reading the
 * weight and slant from the first font name ("Noto Sans Bold", "... Italic");
 * "system-ui" is the font it then asks the browser for. Measured on the
 * world view: 14 glyph files (570 KB, the non-Latin ranges found only once
 * tiles arrive) against about 25 ms drawing its 300 characters locally;
 * MapLibre draws the complex scripts (Arabic, Devanagari…) locally anyway.
 * The icons go: the place dots beside city, town and village names, the
 * airport symbol (its name stays), and the road-number shields (from z11).
 */
function withoutDownloads(style: StyleJson): StyleJson {
  delete style.sprite;
  delete style.glyphs;
  style.layers = style.layers.filter((l) => {
    const icon = l.layout?.['icon-image'];
    if (icon === undefined) return true;
    if (!l.layout?.['text-field'] || /shield/.test(l.id)) return false; // icon is the point (shields' text sits on them)
    for (const k of Object.keys(l.layout)) if (k.startsWith('icon-')) delete l.layout[k];
    return true;
  });
  for (const l of style.layers) {
    const font = l.layout?.['text-font'];
    if (Array.isArray(font) && font.every((f) => typeof f === 'string') && !font.includes('system-ui')) l.layout!['text-font'] = [...font, 'system-ui'];
  }
  return style;
}
function loadBasemap(warn: (m: string) => void): Promise<StyleJson | null> {
  basemap ??= (async () => {
    const get = async (url: string) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return r.json();
    };
    const [style, tilejson] = await Promise.all([get(`${OFM}/styles/positron`), get(`${OFM}/planet`)]);
    // (The style's other source, a shaded-relief raster, has no layers in Positron.)
    style.sources = {
      openmaptiles: {
        type: 'vector',
        tiles: tilejson.tiles,
        minzoom: tilejson.minzoom,
        maxzoom: tilejson.maxzoom,
        bounds: tilejson.bounds,
        attribution: tilejson.attribution,
      },
    };
    for (const l of style.layers) if (l.source && !style.sources[l.source]) throw new Error(`basemap layer ${l.id} uses ${l.source}`);
    return withoutDownloads(style as StyleJson);
  })().catch((err) => {
    warn(`basemap style not inlined (${err}); the page will fetch it`);
    return null;
  });
  return basemap;
}

/**
 * `virtual:basemap-style`: the style above, inlined, so the map needs no
 * style request and no TileJSON request after it: its first tiles are
 * requested as soon as it starts. If OpenFreeMap was unreachable at build
 * time, the style's URL instead (the page then fetches it as before).
 */
function basemapStyle(): Plugin {
  const id = 'virtual:basemap-style';
  let building = false;
  let openingTiles: string[][] = [];
  return {
    name: 'basemap-style',
    configResolved(config) {
      building = config.command === 'build';
    },
    resolveId: (s) => (s === id ? '\0' + id : undefined),
    async load(s) {
      if (s !== '\0' + id) return;
      const style = await loadBasemap((m) => this.warn(m));
      const styleText = JSON.stringify(style ?? `${OFM}/styles/positron`);
      const template = style?.sources.openmaptiles.tiles?.[0];
      const compactTiles: Record<string, string> = {};
      if (building && style && template) {
        const tileUrl = (z: number, x: number, y: number) =>
          template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
        // Cover the default globe and the first zoom-in. Higher zooms
        // continue to use the same OpenFreeMap version.
        const urls: [string, number][] = [];
        for (let z = 0; z <= 3; z++) {
          for (let x = 0; x < 2 ** z; x++) {
            for (let y = 0; y < 2 ** z; y++) {
              urls.push([tileUrl(z, x, y), z]);
            }
          }
        }
        const emitted = new Set<string>();
        for (let i = 0; i < urls.length; i += 6) {
          await Promise.all(urls.slice(i, i + 6).map(async ([url, z]) => {
            try {
              const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const bytes = new Uint8Array(await response.arrayBuffer());
              // Also drops what Positron never draws at this zoom (most of these
              // tiles' bytes are state and province labels it shows from z5).
              const compact = gzipSync(compactBasemapTile(bytes, styleText, z));
              const hash = createHash('sha256').update(compact).digest('hex').slice(0, 20);
              // Serve the gzip stream as an opaque asset, so static hosts
              // don't assign a Content-Encoding and decompress it for us.
              const fileName = `basemap/${hash}.bin`;
              if (!emitted.has(fileName)) {
                this.emitFile({ type: 'asset', fileName, source: compact });
                emitted.add(fileName);
              }
              compactTiles[url] = fileName;
            } catch (error) {
              this.warn(`using OpenFreeMap at runtime for ${url} (${error})`);
            }
          }));
        }
        openingTiles = OPENING_TILES.map((coords, z) => coords.map(([x, y]) => compactTiles[tileUrl(z, x, y)]).filter(Boolean));
      }
      const manifest = JSON.stringify(compactTiles, Object.keys(compactTiles).sort());
      return `export default ${styleText}; export const compactTiles = ${manifest};`;
    },
    transformIndexHtml: {
      order: 'post',
      handler() {
        if (!openingTiles.some((tiles) => tiles.length)) return;
        // The markup and CSS are already in place, so measure the same map
        // pane the app will use. inlineIntoHtml puts the app module after this.
        return [{
          tag: 'script',
          injectTo: 'body',
          children: `(() => {
const params = new URLSearchParams(location.hash.slice(1));
if (!window.DecompressionStream || ['item', 'lat', 'lon', 'z'].some(key => params.has(key))) return;
const map = document.getElementById('map');
const globeZoom = ${globeZoomForSize.toString()};
const phone = matchMedia('(max-width: 720px), (max-height: 500px)').matches;
const z = Math.floor(globeZoom(Math.min(map.clientWidth, map.clientHeight), phone ? 0.75 : 1.1));
for (const path of ${JSON.stringify(openingTiles)}[z]) {
  const link = document.createElement('link');
  link.rel = 'preload';
  link.as = 'fetch';
  link.crossOrigin = 'anonymous';
  link.fetchPriority = 'high';
  link.href = path;
  document.head.appendChild(link);
}
})()`,
        }];
      },
    },
  };
}

/**
 * At the top of the page, before the app's own 1.8 MB script has even been
 * parsed (meta charset stays first):
 * - start reading the footprint archive on S3 at low priority for the search index (the
 *   catalogue worker reads every z7 tile from it in a few batched range
 *   requests; the map itself gets footprint tiles from the edge Worker):
 *   its first 16 KiB (header and root directory, the range PMTiles reads
 *   first) and, the moment that arrives, the start of its leaf directories.
 *   The first leaf holds zooms 0-7; it sits near the end of the file at an
 *   offset that changes with each rebuild, so only the header can say where.
 *   earlyreads.ts hands both to the worker (window.footprintReads). Like
 *   PMTiles, uncached in Chromium on Windows (its cached range responses are
 *   unreliable there).
 * - open a connection to the edge Worker for footprints and buildings.
 *   The opening basemap tiles are same-origin. Preconnect to OpenFreeMap
 *   for high-zoom position links or browsers that can't use compact tiles,
 *   and to TiTiler and the STAC API when the link opens an image.
 */
function earlyFetches(): Plugin {
  return {
    name: 'early-fetches',
    transformIndexHtml() {
      const js = `(function(){
var u=navigator.userAgent,noStore=/Windows/.test(u)&&/Chrome|Chromium|Edg|OPR|Brave/.test(u);
var R=window.footprintReads=[];
function read(s,n){var p=fetch(${JSON.stringify(FOOTPRINTS_PMTILES)},{headers:{Range:"bytes="+s+"-"+(s+n-1)},cache:noStore?"no-store":"default",priority:"low"}).then(function(r){if(r.status!==206){if(r.body)r.body.cancel();return}var h=function(k){return r.headers.get(k)||void 0};return r.arrayBuffer().then(function(d){return{offset:s,data:d,etag:h("ETag"),cacheControl:h("Cache-Control"),expires:h("Expires")}})}).catch(function(){});R.push({offset:s,length:n,read:p});return p}
read(0,16384).then(function(h){if(!h||h.data.byteLength<56)return;var v=new DataView(h.data),u=function(o){return v.getUint32(o+4,true)*4294967296+v.getUint32(o,true)},n=u(48);if(n)read(u(40),Math.min(n,32768))});
function preconnect(href){var l=document.createElement("link");l.rel="preconnect";l.href=href;l.crossOrigin="anonymous";document.head.appendChild(l)}
var p=new URLSearchParams(location.hash.slice(1));
preconnect("${EDGE_ORIGIN}");
if(!window.DecompressionStream||Number(p.get("z"))>=4)preconnect("${OFM}");
if((p.get("item")||"").includes("/")){preconnect("${new URL(TITILER_URL).origin}");preconnect("${new URL(STAC_URL).origin}")}
})()`;
      return [
        { tag: 'meta', attrs: { charset: 'UTF-8' }, injectTo: 'head-prepend' as const },
        { tag: 'script', children: js.replace(/\n/g, ''), injectTo: 'head-prepend' as const },
      ];
    },
  };
}

/**
 * Puts the built script and stylesheet into index.html itself, so the page
 * arrives as one response (gzipped by the host) with nothing further to
 * fetch before the app starts. The country worker loads separately.
 */
function inlineIntoHtml(): Plugin {
  return {
    name: 'inline-into-html',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      const html = bundle['index.html'];
      if (html?.type !== 'asset') return;
      const take = (ref: string) => {
        const name = ref.replace(/^\.\//, '');
        const file = bundle[name];
        if (!file) throw new Error(`inline: ${name} not in bundle`);
        delete bundle[name];
        return file.type === 'chunk' ? file.code : String(file.source);
      };
      // A closing tag inside the code would end the element early. ("<!--"
      // could also confuse the parser there; there is none, and escaping it
      // safely depends on context, so the build fails if one appears.)
      const guard = (code: string, tag: string) => {
        if (code.includes('<!--')) throw new Error('inline: "<!--" in inlined code');
        return code.replace(new RegExp(`</(${tag})`, 'gi'), '<\\/$1');
      };
      // The script (1.7 MB, deferred anyway as a module) goes at the end of
      // the body, so the styles and markup ahead of it are parsed first.
      const scripts: string[] = [];
      const page = String(html.source)
        .replace(/\s*<script type="module" crossorigin src="([^"]+)"><\/script>/g, (_m, src) => {
          scripts.push(`<script type="module">${guard(take(src), 'script')}</script>`);
          return '';
        })
        .replace(/<link rel="stylesheet" crossorigin href="([^"]+)">/g, (_m, href) => `<style>${guard(take(href), 'style')}</style>`);
      const end = page.lastIndexOf('</body>');
      if (end < 0) throw new Error('inline: no </body>');
      const out = `${page.slice(0, end)}${scripts.join('')}\n  ${page.slice(end)}`;
      if (/(src|href)="\.\/assets\//.test(out)) throw new Error('inline: index.html still references assets/');
      const left = Object.keys(bundle).filter((k) => k !== 'index.html'
        && !/^country\.worker-[\w-]+\.js$/.test(k) && !COMPACT_BASEMAP_ASSET.test(k));
      if (left.length) throw new Error(`inline: not inlined: ${left.join(', ')}`);
      html.source = out;
    },
  };
}
