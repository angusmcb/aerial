// Older satellite captures uploaded to OAM cut into tiles (DigitalGlobe's
// open data, 2011-2019: 9-203 tiles each), listed in public/tiled/captures.json by
// scripts/tiled_captures.py. Each is shown as one image: one card with its
// own name and area, one outline traced from its pixels (not a grid of
// boxes), one link, and from zoom 11 one mosaic (mosaic.ts). Newer uploads
// come whole, so the list is fixed.
//
// Fetched after the page, as a plain file (a lazy import() left an unfilled
// preload placeholder in the script inlined into index.html): until then
// tiles group as before (captures.ts).

export interface TiledCapture {
  id: string;
  name: string;
  catalogId: string | null;
  sensor: string | null;
  date: string;
  gsd: number | null;
  bbox: [number, number, number, number];
  /** m², inside the outline */
  area: number;
  /** The lon/lat box public/tiled/<id>.webp, the whole capture's picture,
   * covers (Web Mercator); null if there is none. */
  picture: [number, number, number, number] | null;
  members: string[];
  /** MultiPolygon coordinates */
  outline: number[][][][];
}

const byMember = new Map<string, TiledCapture>();
const byId = new Map<string, TiledCapture>();
/** Tiles of captures not worth showing (scripts/tiled-captures-exclude.json). */
const excluded = new Set<string>();

export const tiledReady: Promise<TiledCapture[]> = fetch(
  new URL("tiled/captures.json", document.baseURI),
)
  .then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<{
      captures: TiledCapture[];
      excluded?: Array<{ members: string[] }>;
    }>;
  })
  .then(
    (data) => {
      for (const c of data.captures) {
        byId.set(c.id, c);
        for (const id of c.members) byMember.set(id, c);
      }
      for (const c of data.excluded ?? [])
        for (const id of c.members) excluded.add(id);
      return data.captures;
    },
    (e) => {
      console.warn("No tiled captures", e);
      return [];
    },
  );

/** A tile of a capture hidden on purpose: not listed, outlined or picked on the map. */
export const isExcluded = (f: { collection: string; id: string }) =>
  f.collection === "openaerialmap" && excluded.has(f.id);
export const excludedIds = () => [...excluded];

/** The listed capture an OAM item is a tile of. */
export function tiledOf(f: {
  collection: string;
  id: string;
}): TiledCapture | undefined {
  return f.collection === "openaerialmap" ? byMember.get(f.id) : undefined;
}

export const tiledById = (id: string) => byId.get(id);
