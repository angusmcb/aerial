// A few cleaning workers (clean.worker.ts), so several images clean at once
// on other cores and the main thread stays free for the map and the list.
// Inlined (a blob, like the search worker): a few KB, needed for the first
// thumbnails, so not worth a request of its own.
import CleanWorker from './clean.worker?worker&inline';
import type { Clip } from './cleaning';
import type { CleanReply, CleanRequest, Mask } from './clean.worker';

export type { Mask };

// Distributive Omit, so each request kind keeps its own fields.
type Request = CleanRequest extends infer R ? (R extends CleanRequest ? Omit<R, 'id'> : never) : never;

const SIZE = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
interface Slot {
  worker: Worker;
  busy: number;
}
const slots: Slot[] = [];
interface Pending {
  slot: Slot;
  resolve: (r: CleanReply) => void;
  reject: (e: Error) => void;
  onPart?: (r: CleanReply) => void;
}
const pending = new Map<number, Pending>();
let seq = 0;

function addWorker(): Slot {
  const s: Slot = { worker: new CleanWorker(), busy: 0 };
  s.worker.onmessage = ({ data }: MessageEvent<CleanReply>) => {
    const p = pending.get(data.id);
    if (!p) return;
    if ('part' in data && data.part) return p.onPart?.(data);
    pending.delete(data.id);
    p.slot.busy--;
    if ('error' in data) p.reject(new Error(data.error));
    else p.resolve(data);
  };
  slots.push(s);
  return s;
}

// All started with the page, not when the first preview arrives: each
// takes about 20 ms to start (40-60 on the dev server). (Warming them up
// with a made-up image was tried too; it made no measurable difference.)
for (let i = 0; i < SIZE; i++) addWorker();

function slot(): Slot {
  return slots.reduce((a, b) => (b.busy < a.busy ? b : a));
}

function run(req: Request, onPart?: (r: CleanReply) => void): Promise<CleanReply> {
  const s = slot();
  const id = ++seq;
  s.busy++;
  return new Promise((resolve, reject) => {
    pending.set(id, { slot: s, resolve, reject, onPart });
    s.worker.postMessage({ ...req, id });
  });
}

/** A map tile or placeholder, cleaned and cut to `clip`. */
export async function cleanTile(blob: Blob, url: string, pal?: Uint8Array, clip?: Clip | null): Promise<ImageBitmap> {
  const r = await run({ op: 'tile', blob, url, pal, clip });
  return (r as { bitmap: ImageBitmap }).bitmap;
}

/** An image cleaned and scaled to at most `size` px, as WebP. */
export async function cleanImage(blob: Blob, url: string, size: number, pal?: Uint8Array): Promise<Blob> {
  const r = await run({ op: 'image', blob, url, pal, size });
  return (r as { blob: Blob }).blob;
}

export type PreviewResult = { white: true } | { white?: false; any: boolean; mask: Mask };

/**
 * A prefetched preview: unless `whiteCheck` finds a white surround, its
 * thumbnail (`thumb` px, WebP) comes first through `onThumb`, then whether
 * it has any pixels and its alpha mask (`mask` px).
 */
export async function cleanPreview(
  blob: Blob,
  url: string,
  opts: { pal?: Uint8Array; whiteCheck: boolean; thumb: number; mask: number },
  onThumb: (b: Blob) => void,
): Promise<PreviewResult> {
  const r = await run({ op: 'preview', blob, url, ...opts }, (p) => onThumb((p as { blob: Blob }).blob));
  return r as PreviewResult;
}
