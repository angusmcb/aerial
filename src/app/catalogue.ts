// Every image in the catalogue, for search: read from the footprint archive's
// zoom 7 tiles. Lower zooms drop small footprints (z3 has 15,447 images, z6
// 22,465, z7 22,682, z8 22,749): z7 covers about 99.7% for 2.9 MB
// transferred. The map's own filter is exact at every zoom; only the
// suggestions can miss a few tiny images. Loaded in the background shortly
// after the page opens (see main.ts).

export interface Entry {
  props: Record<string, unknown>;
  bbox: [number, number, number, number]; // lon/lat, coarse (z7 tile precision)
  haystack: string;
}

// Inlined into the page (as a blob), like everything else.
import CatalogueWorker from './catalogue.worker.ts?worker&inline';
import { pageReads, settledReads } from './earlyreads';

let loading: Promise<Entry[]> | null = null;

export function loadCatalogue(): Promise<Entry[]> {
  loading ??= new Promise<Entry[]>((resolve, reject) => {
    const worker = new CatalogueWorker();
    worker.onmessage = (e: MessageEvent<{ entries?: Entry[]; error?: string }>) => {
      worker.terminate();
      if (e.data.entries) resolve(e.data.entries);
      else reject(new Error(e.data.error ?? 'catalogue failed'));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message));
    };
    // The archive's header and first directories, already read by the page.
    void settledReads(pageReads()).then((reads) => worker.postMessage({ reads }));
  }).catch((err) => {
    loading = null; // try again next time
    throw err;
  });
  return loading;
}
