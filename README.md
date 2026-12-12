# oam-viewer

Local UI work for browsing OpenAerialMap imagery, built outside the Hugging Face Space and ported later.

## Browse page (`index.html`, `src/app/`)

- **Data, with no backend:** OAM's public footprint PMTiles (`global-data.pmtiles`); HOT's TiTiler for previews, thumbnails and per-file nodata type (`/info`); STAC for exact bounds (batched) and for restoring a shared link.
- Footprints and the image list at every zoom; below zoom 9 each footprint also gets a dot so small images stay visible.
- Filters: source, platform, date (last 7/30 days or a year), resolution, license. Sort: newest, oldest, sharpest, coarsest. The list says how many images the filters hide.
- **One preview at a time:** select from the list or the map. For every image in view (up to 150, list order first, re-queued after each pan), the bbox, nodata type and a 512 px placeholder are fetched ahead of time, so a click shows the placeholder at once and the previous image stays until it does; TiTiler tiles then fill in.
- **nodata:** Planet (alpha band) never gets `nodata=0`. Everything else gets `nodata=0`, as on imagery.hotosm.org, unless TiTiler's `/info` reports an alpha band. An internal mask isn't trusted: some Vantor files report one that leaves their black border unmasked (e.g. `1030010129A7DF00`).
- **Edge rim:** pixels next to nodata are rarely exactly 0 (overview averaging, compression), so tiles and the placeholder load through a `clean+https://` MapLibre protocol (`src/app/edges.ts`) that floods from transparent pixels through near-black ones (≤ 28) and clears them. Dark pixels inside the image are never reached. It then peels one more edge pixel (part image, part black, so a dark outline) and fades the next to half opacity, which smooths stair-steps on slanted edges. The sidebar's list thumbnails and details image go through the same cleaner (`observeCleanImages`), fetched as they scroll into view.
- **Outlines:** footprint outlines are drawn under the imagery, and the selected image has none: its own edge shows where it is, and the footprints are bounding rectangles that never match it exactly. The hovered image's outline is drawn on top.
- **Resolution filter:** High (≤ 1.5 m, the default), Low (> 1.5 m) or Any. Coarse images (Sentinel-2 uploads, 20–280 m) have footprints spanning countries, so they're hidden unless asked for. The URL only records `res` when it differs from the default.
- **Duplicates:** Vantor scenes also uploaded to OAM (matched by the 16-character catalog ID in the title, WorldView `10…` and Legion `B1…` alike) are listed once, as the Vantor original, with the OAM copy under "Also in" (often a much smaller download). Clicking where images overlap gives a newest-first stack you step through with ‹ › or `[` `]`.
- Details: zoom to image, download GeoTIFF, copy TMS, open in iD/JOSM, copy link. The URL hash holds the view, filters and selected item.

## TiTiler vs direct COG test (`compare.html`, `src/compare/`)

A test page comparing two ways of showing a preview:

- **TiTiler:** HOT's dynamic tiler at `tiles.imagery.hotosm.org`, the same one imagery.hotosm.org uses.
- **Direct COG:** the browser reads byte ranges of the COG on S3 with geotiff.js, picks the matching overview, and warps from the file's CRS (UTM) to Web Mercator itself (`src/cog.ts`, a MapLibre `cog://` protocol).

The basemap is OpenFreeMap Positron. The maps are synced side by side. **Benchmark this view** loads each path in turn (never both at once) and records how long the view takes to settle, plus requests, bytes and per-tile time. **Bust caches** adds a `cb` query parameter so the run misses CloudFront, the browser cache and geotiff's block cache.

```bash
npm install
npm run dev
```

The URL hash keeps the item and view, e.g. `#item=5eac04b63295f300072a6d5f&lat=-6.816&lon=39.28&z=16`.

Stack: vanilla TypeScript + Vite + MapLibre GL. A framework comes in only when vanilla state management starts to hurt.

- **Outlines and clicks:** footprints are bounding rectangles, so each image's 512 px placeholder (prefetched anyway) also yields a 128 px mask of where it has pixels. Clicks and hover only count images whose pixels are under the cursor, and the rectangle is swapped for an outline traced from the mask (row extremes, Douglas-Peucker smoothed). Outlines live in one GeoJSON source that only grows, batched every 300 ms, filtered like the footprints, and all drawn under the imagery.
- **Dots** mark footprints under 10 px on screen, at any zoom.
- **Globe:** MapLibre's globe projection, which flattens to Web Mercator by about z12. A visit without a position in the link starts on the whole globe turning slowly (4°/s); any touch of the map or a selection stops it. MapLibre only returns features on the visible side, so the list follows the globe; during the spin it refreshes every 2 s.
- **Side panel:** re-rendered only when its content changes; the preview keeps its <img> and has a fixed height, so panning and loading don't make it jump.
- **Dates** are capture dates (STAC `end_datetime`, Vantor `datetime`); the details panel also shows the upload date (`created`, Vantor `ingestion_datetime`). The date filter is one dropdown: last 30 days, last 12 months, last 5 years or all.
- **16-bit files** (some DigitalGlobe uploads, values to 4095) get a `rescale` from TiTiler band statistics: 2nd to 98th percentile, or, where the top saturates, at most 4x the median. Pixel sizes stored in degrees (EPSG:4326 files) are converted to metres.
- **Area** in the details panel is measured from the image's pixel mask, or the bounding box until that is ready.
- **Credits** sit behind the (i) button: the basemap's, OpenAerialMap for footprints, and the selected image's provider and licence.
- **Links** hold the selected image and the filters, not the map position: opening one zooms to the image (or shows the spinning globe if none is selected). Each new selection is a browser history entry, so Back and Forward step between selections; panning and filter changes don't add entries. Older links with `lat`/`lon`/`z` still open at that position.
- **Vantor and Planet titles** are the event, like the Maxar uploads to OAM ("Nepal Flooding Aug 2026 (post-event)"), with the capture date and satellite or provider underneath. Vantor images whose titles lack the event (the DRC Ebola set) take it from the file path (`events/DRC-Ebola-May-2026/`), which search also matches; Planet titles lose the trailing item ID and UTC timestamp, and gain pre/post-event from the path. The provider row is left out when the source name already says it.
- **Dots** show for footprints under 10 px on screen. That is worked out from each footprint's ground size and the zoom, for every loaded footprint, so panning never changes it.
- **Labels on the globe** are drawn on the surface: they curve and foreshorten towards its edge and turn with it. Zoomed out, each label shrinks with the globe below the zoom where it first appears, fading out once too small to read; it never grows past Positron's own size (a version that did made the globe a map of country names). Place names (countries, cities, towns, villages) are dark grey regular rather than Positron's black (bold for countries and capitals), so the imagery leads; size still ranks them. From zoom 6 the map is flat and labels stand upright even when the map is rotated.
- **Dark shadows** can contain pixels that are exactly 0, which `nodata=0` makes transparent. The edge cleaner treats small transparent specks that don't reach the tile edge as image (black) and doesn't flood from them, so cloud shadows aren't cut out. The flood from the real empty area goes without limit only through almost-black pixels (≤ 8, the collar); dark-but-not-black pixels (9–28, the compression rim) are removed only within 3 px of it, so terrain shadows touching the edge stay (a SkySat image of Bhutan's mountains lost a quarter of its area before).
- **List thumbnails** are made from the 512 px previews the background prefetch downloads (first 200 images in list order), so returning to the list after selecting an image shows them at once, with no second download; the details panel's image comes from the same prefetch. Below the prefetched images, thumbnails load about 15 cards ahead of the scroll. The list shows 100 cards and adds the next 100 as you scroll near the end.
- **Stacks** (several images at one point): ‹ and › stop at the first and last image. The images either side of the selected one are prefetched first, and their tiles for the current view are fetched into the browser cache (TiTiler sends `max-age=3600`), so stepping draws from cache.
- **Search** (top of the sidebar) only finds things; it never filters the map or list (an earlier version did, which left filters active that the box no longer showed). It suggests images and places as you type. Images come from an index of the footprint archive's zoom 7 tiles (about 99.7% of the catalogue; lower zooms drop small footprints), built in a Web Worker shortly after the page opens: 2.9 MB, read in a few large range requests because S3 serves the archive over HTTP/1.1. Words match from their start, against title, provider, item ID and the Vantor event folder, within the current filters. Places come from [Photon](https://photon.komoot.io) (OpenStreetMap; the typed text is sent there), plus a small table of country abbreviations it doesn't know (DRC, CAR, UAE, ISO3 codes such as SSD). Choosing an image opens it and a place flies there; Enter goes to a country named by the text ("Kenya", "DRC"), otherwise takes the top suggestion.
- **Broken files are flagged.** Some catalogue entries can't be shown: the file has no image data (every pixel masked: IOM's "Port-au-Prince June 2014 part4", "Siaya"; OAM's own thumbnails are blank too), or the tile server can't read it (RIT's 2018 Port-au-Prince mosaic is truncated: its TIFF index points to the end of the file, in both S3 copies). The viewer finds out when it fetches the preview (no visible pixels, or TiTiler answering 500) and marks the card "No data" or "Unreadable", with a note in the details panel. Both are grey and the card is dimmed: these images should recede, not draw the eye.
- **Image appears where its outline was:** the selected image's outline stays until its placeholder or tiles are actually on screen, then goes in the same frame, so there's no blank gap between footprint and image.
- **White surrounds** (about three quarters of the Bolivian drone mosaics, some around Kampala) mark nothing as empty, so `nodata=0` drew them as part of the image. The prefetch spots one from the preview: an unbroken run of near-white (≥ 250 in every channel) along at least 15% of the frame's opaque pixels. "Nakamiro Cathement Area" fills its box on three sides, so a share of the whole frame wasn't enough; bright roofs or clouds at an edge don't make one long run (none in 100 Nepal or 75 Vantor images). Those images get `nodata=255`, and the cleaner floods from the cut-out area through near-white and near-black pixels (Nakamiro's surround also has black blocks). TiTiler also cuts pure-white pixels inside the image, but the cleaner restores those small specks (no holes left in 7 images checked).
- **Palette images** (one band of colour-table indices, many of the same Bolivian survey uploads) came out from TiTiler as grey indices, black specks on white. The viewer reads the colour table from the COG header (`src/app/palette.ts`), fetches those images as PNG so the indices arrive intact, and colours them in the cleaner. Their surround is whichever index fills the frame (white is index 225 in "Urb. Usuri - Santa Cruz", whose index 0 is a dark green), and they skip the edge flood: forest colours would count as a black collar and cut notches into them.
- **Mobile** (≤ 720 px: map on top, panel below): the filters fold away behind a "Filters" button beside the sort menu (showing how many are on), and stay out while the list is truly empty (not while it is still loading, when they used to flash up for a second) so they can always be changed. With an image selected, the panel drops the search box and the image thumbnail (it's on the map above), leaving the details. The search dropdown is capped to fit the lower half.
- **Details panel:** one button, "Zoom to image"; the other actions sit in the properties where they belong: File (size · Download GeoTIFF), Tiles (Copy TMS URL), Edit in OSM (iD · JOSM), Share (Copy link). The filters act on the list, so they're hidden while an image's details are open, on every screen size.
- **"No imagery" only when true:** while the footprint tiles for the view are still loading (a fast zoom out reaches tiles not fetched yet), and while zooming out of an empty view, the list says "Loading imagery…".
- **Credits button** (i) on the map is light grey, darker on hover.
- **Detected buildings** come from the buildings STAC catalogue (`https://buildings.angusmcb.com/stac/catalog.json`, `src/app/buildings.ts`), which has one item per source image at `collections/{collection}/items/{id}.json`, using the source's own IDs (a 404 means none yet). Selecting an image asks for its item; if there is one, its PMTiles (layer `buildings`, z12-16) are drawn over the image, under the labels, in magenta with a light fill. A chip at the bottom left of the map is both the layer's key and its switch: a magenta swatch, the count ("1,019 buildings") and an eye; clicking it hides or shows them (on by default; the choice holds while you browse). Below z12 it adds "zoom in to see". It only appears for images that have buildings. The host allows cross-origin GETs (`Access-Control-Allow-Origin: *`), so the browser reads it directly.
- **Spin guard:** the opening globe spin also stops if the zoom changes under it, so a page embedding the viewer can move the map in code.

## Deployment

Pushing to `main` builds the site with GitHub Actions (`.github/workflows/pages.yml`) and publishes it with GitHub Pages at [angusmcb.com/aerial](https://angusmcb.com/aerial/). Asset paths are relative (`base: './'`), so it works from any sub-path.

## Loading speed

`npm run build` makes the viewer a single `index.html` (about 500 KB gzipped) with everything inlined, so it arrives in one response with nothing further to fetch before the app starts (plugins in `vite.config.ts`):

- **Script and styles** are inlined. The script sits at the end of the body, so the styles and markup are parsed first. The build fails if anything is left un-inlined, or if the code contains `<!--`, which can't be safely escaped inside a script.
- **Workers** are inlined too. MapLibre's worker is bundled as text and started from a blob; the search-index worker uses Vite's `?worker&inline`.
- **The basemap style** is fetched from OpenFreeMap at build time and inlined, with its vector source pointing straight at the planet tiles. That skips the style request and the TileJSON request that otherwise come before the first basemap tile.
  - It names the planet version current at build time, not `planet/latest`. Tiles are cached for 10 years, so with a fixed URL a returning visitor could see tiles from two versions side by side.
  - OpenFreeMap serves current data for versions it has dropped, so the pinned URL never breaks, but the same mixing could start once it has moved on. The Pages workflow therefore rebuilds weekly (Mondays). GitHub pauses scheduled workflows after 60 days without commits, so after a quiet spell run it by hand from the Actions tab.
  - If OpenFreeMap can't be reached during a build, the page fetches the style at runtime instead.
- **A one-line script at the top of the page**, straight after `<meta charset>`:
  - Requests the footprint archive's header (its first 16 KiB) before the app script is parsed. `mapview.ts` hands that response to PMTiles as its first read. Like PMTiles itself, it skips the cache in Chromium on Windows.
  - Preloads the basemap sprite (`@2x` on high-DPI screens) and the first glyph ranges, which labels wait for.
  - Opens a connection to the basemap host, and to TiTiler and the STAC API only when the link opens an image.
- **Footprints** are added as soon as the style is ready. MapLibre's `load` event waits for the basemap to finish drawing and held them back by about a second. The search index (2.9 MB, from the same host) still waits for the first complete drawing, so it doesn't compete with the first tiles.

The compare page (`compare.html`, a benchmark) is built separately and isn't inlined.
