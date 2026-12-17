// Decodes and cleans TiTiler images off the main thread (see cleanpool.ts).
// Decoding, cleaning and encoding a 512 px preview took 50-150 ms on the
// main thread, while the page was also loading: the list's thumbnails
// waited for one another and for everything else there.
import { applyPalette, cleanPixels, clipTo, whiteFrame, type Clip } from './cleaning';

export type CleanRequest =
  | { id: number; op: 'tile'; blob: Blob; url: string; pal?: Uint8Array; clip?: Clip | null }
  | { id: number; op: 'image'; blob: Blob; url: string; pal?: Uint8Array; size: number }
  | { id: number; op: 'preview'; blob: Blob; url: string; pal?: Uint8Array; whiteCheck: boolean; thumb: number; mask: number };

export interface Mask {
  w: number;
  h: number;
  on: Uint8Array;
}
export type CleanReply =
  | { id: number; error: string }
  | { id: number; bitmap: ImageBitmap }
  | { id: number; blob: Blob; part?: 'thumb' }
  | { id: number; white: true }
  | { id: number; any: boolean; mask: Mask };

async function decode(blob: Blob, pal?: Uint8Array) {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  if (pal) {
    applyPalette(img, pal);
    ctx.putImageData(img, 0, 0);
  }
  return { canvas, ctx, img };
}

/** `src` drawn at most `size` px on its long side (smoothed). */
function scaled(src: OffscreenCanvas, size: number): OffscreenCanvas {
  const k = Math.min(1, size / Math.max(src.width, src.height));
  if (k === 1) return src;
  const out = new OffscreenCanvas(Math.max(1, Math.round(src.width * k)), Math.max(1, Math.round(src.height * k)));
  const ctx = out.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, out.width, out.height);
  return out;
}

// PNG, not WebP: on a loading page the first five thumbnails drew about
// 50 ms sooner (medians of 13 fresh loads of the built site, 88 against
// 142 ms after the cards), though alone each encodes in 1-4 ms against
// 3-8. The files are bigger (37 KB against 8 for a 144 px thumbnail), but
// they only live in memory as object URLs.
const encode = (c: OffscreenCanvas) => c.convertToBlob({ type: 'image/png' });

async function handle(m: CleanRequest): Promise<void> {
  const { canvas, ctx, img } = await decode(m.blob, m.pal);
  if (m.op === 'preview' && m.whiteCheck && whiteFrame(img)) return void postMessage({ id: m.id, white: true });

  cleanPixels(img, m.url, !!m.pal);
  ctx.putImageData(img, 0, 0);

  // The list thumbnail first, cleaned at full size and then scaled down.
  // (Cleaning a scaled-down copy instead saved about 1 ms of the 4 a 512 px
  // preview takes here, and left its edges jagged and flecked.)
  if (m.op === 'preview') postMessage({ id: m.id, blob: await encode(scaled(canvas, m.thumb)), part: 'thumb' });

  if (m.op === 'tile') {
    const out = m.clip ? clipTo(canvas, m.clip, m.url) : canvas;
    const bitmap = out.transferToImageBitmap();
    return void postMessage({ id: m.id, bitmap }, { transfer: [bitmap] });
  }
  if (m.op === 'image') return void postMessage({ id: m.id, blob: await encode(scaled(canvas, m.size)) });

  // Where the image has pixels: a small alpha mask for hit-testing and outlines.
  let any = false;
  for (let i = 3; i < img.data.length && !any; i += 4) any = img.data[i] !== 0;
  const s = scaled(canvas, m.mask);
  const px = s.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, s.width, s.height).data;
  const on = new Uint8Array(s.width * s.height);
  for (let i = 0; i < on.length; i++) on[i] = px[i * 4 + 3] > 64 ? 1 : 0;
  postMessage({ id: m.id, any, mask: { w: s.width, h: s.height, on } }, { transfer: [on.buffer] });
}

onmessage = ({ data }: MessageEvent<CleanRequest>) => {
  handle(data).catch((e) => postMessage({ id: data.id, error: String(e?.message ?? e) }));
};
