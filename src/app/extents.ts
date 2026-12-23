// Image boxes read from the footprint tiles, and when they can be trusted.
// A tile's coordinates are whole units, 4096 across: 2.4 km each at z2, 76 m
// at z7. A footprint smaller than that is kept as a one-unit square, which
// says roughly where the image is but nothing about its size.

export type Bbox = [number, number, number, number];

/** One step of the tile's coordinate grid, in degrees of longitude. */
export const tileStep = (z: number) => 360 / 2 ** z / 4096;

export function union(a: Bbox | undefined, b: Bbox): Bbox {
  return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b;
}

/** Lng/lat extent of a (tile-clipped) geometry. */
export function geometryBbox(g: GeoJSON.Geometry): Bbox | undefined {
  const b: Bbox = [Infinity, Infinity, -Infinity, -Infinity];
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

/** A one-unit square from a tile at `z`: too small there to have a size. */
export function isPlaceholder(b: Bbox, z: number): boolean {
  const most = tileStep(z) * 1.5;
  return b[2] - b[0] <= most && b[3] - b[1] <= most;
}

/** What is known of a footprint's size, for its dot. */
export interface SeenSize {
  bbox: Bbox;
  /** Only placeholders seen so far: `bbox` is a point. */
  point: boolean;
}
/** With another piece of it seen, in a tile at `z`. A placeholder counts as
 * a point, and gives way to a real outline: its middle can be over 1 km from
 * the image, so merging the two would make a 50 m image look too big for a
 * dot. */
export function withPiece(seen: SeenSize | undefined, piece: Bbox, z: number): SeenSize {
  if (!isPlaceholder(piece, z)) return { bbox: union(seen?.point ? undefined : seen?.bbox, piece), point: false };
  if (seen) return seen;
  const [x, y] = [(piece[0] + piece[2]) / 2, (piece[1] + piece[3]) / 2];
  return { bbox: [x, y, x, y], point: true };
}

/** Tiles from this zoom in place an image to within about 40 m: enough to
 * tell whether two images touch, or are one uploaded twice. */
const PLACED_FROM = 7;
/** Whether a piece from a tile at `z` can say which images belong together. */
export const placesImage = (piece: Bbox, z: number) => z >= PLACED_FROM && !isPlaceholder(piece, z);
