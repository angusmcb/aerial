// Cleaning TiTiler imagery for the map and the list: the pixel work is in
// cleaning.ts and runs in workers (cleanpool.ts).
import { addProtocol } from 'maplibre-gl';
import { titilerFetch } from '../stac';
import { cleanImage, cleanTile } from './cleanpool';
import type { Clip } from './cleaning';

/**
 * `clean+https://…` loads the image, cleans its edges and hands MapLibre an
 * ImageBitmap. Used for TiTiler tiles and the placeholder.
 */
addProtocol('clean+https', async (params, abort) => {
  const url = params.url.replace(/^clean\+/, '');
  const clip = clipFor(url);
  const res = await titilerFetch(url, { signal: abort.signal });
  // TiTiler answers 404 for tiles outside the image: an empty tile, not an error.
  if (res.status === 404 || res.status === 204) return { data: await createImageBitmap(new ImageData(1, 1)) };
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${params.url}`);
  const [blob, c] = await Promise.all([res.blob(), clip]);
  return { data: await cleanTile(blob, url, paletteOf(url), c) };
});

// ---------- Cutting the map's imagery to the source's outline ----------
// (Why and how: cleaning.ts clipTo.)
const clips = new Map<string, Promise<Clip | null>>();
/** Cut this item's map imagery to `clip` once it resolves (null: don't). */
export function setClip(itemId: string, clip: Promise<Clip | null>): void {
  clips.set(itemId, clip.catch(() => null));
}
/** The item's clip, waiting up to 4 s for its STAC item; else uncut. */
function clipFor(url: string): Promise<Clip | null> {
  const p = clips.get(itemOf(url));
  if (!p) return Promise.resolve(null);
  return Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), 4000))]);
}

// Colour tables of palette images (palette.ts), by item ID.
const palettes = new Map<string, Uint8Array>();
export function registerPalette(itemId: string, rgb: Uint8Array): void {
  palettes.set(itemId, rgb);
}
const itemOf = (url: string) => /\/items\/([^/]+)\//.exec(url)?.[1] ?? '';

/** The colour table to apply to this image's pixels, if a palette image. */
export const paletteOf = (url: string) => palettes.get(itemOf(url));

// ---------- <img> elements in the sidebar ----------
// The list thumbnails get the same treatment as the map: write them as
// <img data-clean-src="…"> and call observeCleanImages.
// Each is fetched and cleaned when it scrolls into view, once per URL.

const cleanedUrls = new Map<string, Promise<string>>();
const ready = new Map<string, string>(); // finished ones, for a synchronous src
function cleanedObjectUrl(url: string): Promise<string> {
  let p = cleanedUrls.get(url);
  if (!p) {
    p = (async () => {
      const res = await titilerFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const objectUrl = URL.createObjectURL(await cleanImage(await res.blob(), url, thumbnailSize || Infinity, paletteOf(url)));
      ready.set(url, objectUrl);
      return objectUrl;
    })();
    p.catch(() => cleanedUrls.delete(url)); // retry next time
    cleanedUrls.set(url, p);
  }
  return p;
}

/**
 * Serve `url` (as an <img data-clean-src>) from a thumbnail made elsewhere:
 * the list's come from the map prefetch's preview (items.ts), so they
 * aren't downloaded twice. No-op if `url` is already cached.
 */
export function provideClean(url: string, thumbnail: Promise<Blob>): void {
  if (cleanedUrls.has(url)) return;
  const p = thumbnail.then((b) => {
    const objectUrl = URL.createObjectURL(b);
    ready.set(url, objectUrl);
    return objectUrl;
  });
  p.catch(() => cleanedUrls.delete(url)); // the card then fetches its own
  cleanedUrls.set(url, p);
}

/** Where a thumbnail can come from instead of its own download: the
 * prefetch's placeholder for the same image (items.ts), started on demand. */
let thumbnailSource: ((url: string) => Promise<Blob> | undefined) | undefined;
let thumbnailSize = 0;
export function setThumbnailSource(source: (url: string) => Promise<Blob> | undefined, maxSize: number): void {
  thumbnailSource = source;
  thumbnailSize = maxSize;
}

const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target as HTMLImageElement;
      io.unobserve(img);
      const url = img.dataset.cleanSrc!;
      const shared = cleanedUrls.has(url) ? undefined : thumbnailSource?.(url);
      if (shared) provideClean(url, shared);
      // If the shared placeholder fails (its job dropped), fetch our own.
      cleanedObjectUrl(url)
        .catch(() => (shared ? cleanedObjectUrl(url) : Promise.reject(new Error('failed'))))
        .then((u) => img.dataset.cleanSrc === url && (img.src = u))
        .catch(() => {
          if (img.dataset.cleanSrc !== url) return;
          // Fall back to the raw image; if TiTiler can't render it either
          // (it answers 500 for some files), show an empty tile, not a broken icon.
          img.onerror = () => img.classList.add('failed');
          img.src = url;
        });
    }
  },
  // Relative to the sidebar's scrolling list (a margin on the window would
  // not reach cards scrolled out of the list): the cards on screen and about
  // two more, since each card's thumbnail starts its image's whole prefetch
  // (items.ts). Was 1400 px, about 15 cards ahead.
  { root: document.getElementById('content'), rootMargin: '200px 0px' },
);

export function observeCleanImages(root: ParentNode): void {
  root.querySelectorAll<HTMLImageElement>('img[data-clean-src]:not([src])').forEach((img) => {
    // Already cleaned: set it now, before the next paint, so a re-rendered
    // panel never shows an empty frame.
    const done = ready.get(img.dataset.cleanSrc!);
    if (done) img.src = done;
    else io.observe(img);
  });
}

export const cleaned = (url: string) => `clean+${url}`;
