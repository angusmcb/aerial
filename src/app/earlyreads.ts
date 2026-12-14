// Reads of the footprint archive started before the app's script runs (by
// the page's inline script, see earlyFetches in vite.config.ts), handed to
// the catalogue worker's PMTiles reader in place of its own requests for the
// same bytes. (The map reads footprint tiles from the edge Worker instead.)
import { EtagMismatch, type RangeResponse, type Source } from 'pmtiles';

export interface EarlyRead {
  offset: number;
  data: ArrayBuffer;
  etag?: string;
  cacheControl?: string;
  expires?: string;
}

/** A read under way: its range is known as soon as it starts. */
export interface PendingRead {
  offset: number;
  length: number;
  read: Promise<EarlyRead | undefined>;
}

/** The page's early reads (none in a worker, or if the script didn't run). */
export function pageReads(): PendingRead[] {
  return (globalThis as { footprintReads?: PendingRead[] }).footprintReads ?? [];
}

// As PMTiles' own FetchSource: Chromium on Windows doesn't cache range
// responses reliably.
const ua = globalThis.navigator?.userAgent ?? '';
const NO_STORE = /Windows/.test(ua) && /Chrome|Chromium|Edg|OPR|Brave/.test(ua);

/**
 * Serves any read that falls inside an early read from its bytes; anything
 * else, or anything the early read failed to get, from the network. The list
 * can grow after construction (the second read only starts once the header
 * has arrived, before PMTiles asks for it).
 *
 * Network reads go to a URL of their own (the range as a query string, which
 * S3 ignores): Chromium's HTTP cache lets only one request at a time read a
 * given URL, so six ranges of the one archive URL arrived one after another
 * (1.1 s); as six URLs, together (0.2 s). Each range stays cacheable, and a
 * rebuilt archive moves its tiles to new offsets, so to new URLs.
 */
export class PrefetchedSource implements Source {
  private reload = false;
  constructor(
    private url: string,
    private reads: PendingRead[],
  ) {}
  getKey = () => this.url;
  async getBytes(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
    // (Not once the archive has changed under them.)
    for (const p of this.reload ? [] : this.reads) {
      if (offset < p.offset || offset + length > p.offset + p.length) continue;
      const r = await p.read.catch(() => undefined);
      const e = r?.etag && !r.etag.startsWith('W/') ? r.etag : undefined; // as FetchSource: weak ETags don't identify bytes
      if (!r || offset + length > r.offset + r.data.byteLength || (etag && e && e !== etag)) continue;
      return {
        data: r.data.slice(offset - r.offset, offset - r.offset + length),
        etag: e,
        cacheControl: r.cacheControl,
        expires: r.expires,
      };
    }
    return this.fetch(offset, length, signal, etag);
  }

  /** As FetchSource.getBytes, at a URL of the range's own. */
  private async fetch(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
    const range = `${offset}-${offset + length - 1}`;
    const r = await fetch(`${this.url}?bytes=${range}`, {
      signal,
      headers: { Range: `bytes=${range}` },
      cache: this.reload ? 'reload' : NO_STORE ? 'no-store' : 'default',
    });
    let e = r.headers.get('ETag');
    if (e?.startsWith('W/')) e = null;
    if (etag && e && e !== etag) {
      // The archive was rebuilt since its header was read: PMTiles reads the
      // header again and retries.
      this.reload = true;
      throw new EtagMismatch(`ETag ${e}, expected ${etag}`);
    }
    if (r.status !== 206) {
      void r.body?.cancel(); // not a range response: don't download the whole archive
      throw new Error(`Range request answered with ${r.status}`);
    }
    return {
      data: await r.arrayBuffer(),
      etag: e ?? undefined,
      cacheControl: r.headers.get('Cache-Control') ?? undefined,
      expires: r.headers.get('Expires') ?? undefined,
    };
  }
}

/** The early reads that succeeded, to post to a worker (whose own reader can't see the page's). */
export async function settledReads(reads: PendingRead[]): Promise<EarlyRead[]> {
  const done = await Promise.all(reads.map((p) => p.read.catch(() => undefined)));
  return done.filter((r): r is EarlyRead => !!r);
}

/** Reads posted from the page, back in the form PrefetchedSource takes. */
export function asPending(reads: EarlyRead[]): PendingRead[] {
  return reads.map((r) => ({ offset: r.offset, length: r.data.byteLength, read: Promise.resolve(r) }));
}
