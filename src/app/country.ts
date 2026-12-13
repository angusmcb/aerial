import { PbfReader } from 'pbf';
import data from 'virtual:country-data';

const [sx, sy] = data.scale;
const [tx, ty] = data.translate;
const cell = (degrees: number) => Math.floor(degrees / 5);

interface Arc {
  x0: number;
  y0: number;
  points: Uint16Array | Uint32Array;
}

export function decodeArcs(): Arc[] {
  const binary = atob(data.arcs);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  const reader = new PbfReader(bytes);
  const arcs: Arc[] = [];
  let scratch = new Uint32Array(0);
  while (reader.pos < reader.length) {
    const length = reader.readVarint() * 2;
    if (scratch.length < length) scratch = new Uint32Array(length);
    let x = 0, y = 0, x0 = Infinity, y0 = Infinity, xmax = 0, ymax = 0;
    for (let i = 0; i < length; i += 2) {
      x += reader.readSVarint();
      y += reader.readSVarint();
      scratch[i] = x;
      scratch[i + 1] = y;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      xmax = Math.max(xmax, x);
      ymax = Math.max(ymax, y);
    }
    // Local origins preserve the atlas grid exactly. Only five arcs in
    // Natural Earth 50m span more than 65,535 steps on either axis.
    const wide = xmax - x0 > 65535 || ymax - y0 > 65535;
    const points = wide ? new Uint32Array(length) : new Uint16Array(length);
    for (let i = 0; i < length; i += 2) {
      points[i] = scratch[i] - x0;
      points[i + 1] = scratch[i + 1] - y0;
    }
    arcs.push({ x0, y0, points });
  }
  return arcs;
}

function buildIndex() {
  const arcs = decodeArcs();
  const cells = new Map<number, Part[]>();
  for (const [name, polygons] of data.countries) {
    for (const ids of polygons) {
      const edges = ids.map(id => arcs[id]);
      let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
      for (const { points: a, x0, y0 } of edges) {
        for (let i = 0; i < a.length; i += 2) {
          west = Math.min(west, x0 + a[i]);
          east = Math.max(east, x0 + a[i]);
          south = Math.min(south, y0 + a[i + 1]);
          north = Math.max(north, y0 + a[i + 1]);
        }
      }
      const part = { name, edges, west, east, south, north };
      for (let x = cell(west * sx + tx); x <= cell(east * sx + tx); x++) {
        for (let y = cell(south * sy + ty); y <= cell(north * sy + ty); y++) {
          const key = x * 100 + y;
          const bucket = cells.get(key);
          if (bucket) bucket.push(part);
          else cells.set(key, [part]);
        }
      }
    }
  }
  return cells;
}

interface Part {
  name: string;
  edges: Arc[];
  west: number;
  east: number;
  south: number;
  north: number;
}

// Count crossings of an eastward ray. Holes toggle parity like outer rings.
// Exclude points on an edge so shared boundaries don't depend on sort order.
function contains(part: Part, x: number, y: number): boolean {
  if (x < part.west || x > part.east || y < part.south || y > part.north) return false;
  let inside = false;
  for (const { points: a, x0, y0 } of part.edges) {
    for (let i = 2; i < a.length; i += 2) {
      const ay = y0 + a[i - 1], by = y0 + a[i + 1];
      if (y < Math.min(ay, by) || y > Math.max(ay, by)) continue;
      const ax = x0 + a[i - 2], bx = x0 + a[i];
      const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      if (cross === 0 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx)) return false;
      if ((ay > y) !== (by > y) && (cross > 0) === (by > ay)) inside = !inside;
    }
  }
  return inside;
}

let index: ReturnType<typeof buildIndex> | undefined;

export function countryAtCentre([w, s, e, n]: number[]): string | undefined {
  if (![w, s, e, n].every(Number.isFinite) || e - w > 180) return;
  const lon = ((w + e + (e < w ? 360 : 0)) / 2 + 540) % 360 - 180;
  const lat = (s + n) / 2;
  index ??= buildIndex();
  const candidates = index.get(cell(lon) * 100 + cell(lat));
  if (!candidates) return;
  const x = (lon - tx) / sx, y = (lat - ty) / sy;
  return candidates.find(part => contains(part, x, y))?.name;
}
