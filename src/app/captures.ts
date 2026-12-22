// Scenes from one satellite capture, listed as one entry.
//
// Planet delivers a strip as a run of scenes, a few seconds apart, from one
// satellite; Vantor a pass as side-by-side strips, 8-25 s apart. Neither is
// marked in the footprint tiles (Planet's STAC has `pl:strip_id`, Vantor's
// nothing), but both follow from what the tiles do carry:
//
// - Planet: same satellite (from the item ID: `20261214_054021_74_300b` is
//   PlanetScope or Pelican satellite 300b; `20231021_153247_ssc1d3_0011` is
//   SkySat 1, detector 3), same delivery folder, each scene within 5 s of
//   the one before. On all 344 Planet items this gave 127 groups against
//   Planet's 128 strips: nothing split, one pair of SkySat strips 5 s apart
//   joined.
// - Vantor: same satellite (`sensor`, e.g. WV02, LG01), same event folder,
//   within 30 s, and touching. Close in time alone isn't enough: a satellite
//   can image two places a few seconds apart.
//
// - OAM: tiles of one image, cut up before upload (DigitalGlobe's 2017
//   hurricane captures come as 9-84 tiles of a few km). Same upload (the
//   COG's folder), title, capture date and sensor, the same resolution (to
//   2%), and touching. An upload can also hold unrelated images, or one
//   image at two resolutions, which those keep apart. Tiles that all share
//   one outline are copies, not tiles, and stay apart. Where the title has
//   a DigitalGlobe/Maxar catalog ID (16 hex characters, 1030010056892D00),
//   that alone names the capture, across uploads, titles and dates: 29 of
//   the 731 IDs in OAM's STAC came as 2-7 uploads, one card each before.

export type Bbox = [number, number, number, number];

export interface CaptureScene {
  id: string;
  collection: string;
  sensor: string;
  date: string; // ISO capture time
  cogUrl: string | null;
  title?: string;
  gsd?: number | null;
}

const PLANET_GAP = 5_000; // ms
const VANTOR_GAP = 30_000;
const TOUCH = 0.002; // degrees: about 200 m of slack between outlines
const OAM_TOUCH = 0.001; // tiles meet exactly; 100 m for outlines rounded in low-zoom tiles

/** Planet's satellite, from the item ID; null if it doesn't look like one. */
export function planetSatellite(id: string): string | null {
  const p = id.split('_');
  if (p.length < 4 || !/^\d{8}$/.test(p[0]) || !/^\d{6}$/.test(p[1])) return null;
  // PlanetScope and Pelican: date_time_fraction_satellite. SkySat:
  // date_time_satelliteDetector_frame (ssc1d3, ssc8 with u0001).
  const s = /^\d\d$/.test(p[2]) ? p[3] : p[2];
  return s ? s.replace(/d\d+$/, '') : null;
}

/** A DigitalGlobe/Maxar catalog ID in an OAM title, e.g. 105001000BB89B00. */
export function catalogId(f: { collection: string; title?: string }): string | null {
  if (f.collection !== 'openaerialmap' || !f.title) return null;
  return /(?<![0-9A-Za-z])(10[1-6]0[0-9A-F]{12}|104A[0-9A-F]{12}|B[0-9A-F]{15})(?![0-9A-Za-z])/.exec(f.title)?.[1] ?? null;
}

/** What a scene must share with others to be in their capture; null: alone. */
function captureKey(f: CaptureScene): string | null {
  const folder = f.cogUrl?.replace(/\/[^/]*$/, '') ?? '';
  if (f.collection === 'planet-opendata') {
    const sat = planetSatellite(f.id);
    // .../pelican-2026-12-14/items/<id>/<id>_visual.tif: the delivery folder.
    return sat && folder ? `planet|${sat}|${folder.replace(/\/items\/[^/]+$/, '')}` : null;
  }
  if (f.collection === 'vantor-opendata') return f.sensor && folder ? `vantor|${f.sensor}|${folder}` : null;
  const cat = catalogId(f);
  if (cat) return `oam|${cat}`;
  // .../<upload>/0/<file>.tif
  return folder && f.title ? `oam|${folder}|${f.title}|${f.date}|${f.sensor}` : null;
}

const touches = (a: Bbox | undefined, b: Bbox | undefined, slack = TOUCH) =>
  !!a && !!b && a[0] <= b[2] + slack && b[0] <= a[2] + slack && a[1] <= b[3] + slack && b[1] <= a[3] + slack;

const sameGsd = (a?: number | null, b?: number | null) => !a || !b || Math.abs(a / b - 1) < 0.02;
const sameBbox = (a: Bbox | undefined, b: Bbox | undefined) => !!a && !!b && a.every((x, i) => Math.abs(x - b[i]) < 1e-5);

/** An upload's images as groups of touching tiles at one resolution. */
function oamTiles<T extends CaptureScene>(run: T[], extent: (f: T) => Bbox | undefined): T[][] {
  const root = run.map((_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
  const ext = run.map(extent);
  for (let i = 0; i < run.length; i++)
    for (let j = i + 1; j < run.length; j++)
      if (sameGsd(run[i].gsd, run[j].gsd) && touches(ext[i], ext[j], OAM_TOUCH)) root[find(i)] = find(j);
  const groups = new Map<number, T[]>();
  run.forEach((f, i) => {
    const k = find(i);
    groups.get(k)?.push(f) ?? groups.set(k, [f]);
  });
  return [...groups.values()].filter((g) => g.length > 1 && !g.every((f) => sameBbox(extent(f), extent(g[0]))));
}

/**
 * The scenes in `list` grouped by capture (`listed`: the capture a scene is
 * listed in, if any, which overrides the rules above): one array per capture, its scenes
 * in time order, and a scene with no others as an array of one. Groups come
 * in the order their first scene has in `list`.
 */
export function groupCaptures<T extends CaptureScene>(
  list: T[],
  extent: (f: T) => Bbox | undefined,
  listed?: (f: T) => string | undefined,
): T[][] {
  const byKey = new Map<string, T[]>();
  for (const f of list) {
    // A capture listed in public/tiled/captures.json (tiled.ts): exactly its tiles.
    const id = listed?.(f);
    const k = id ? `listed|${id}` : captureKey(f);
    if (!k) continue;
    let run = byKey.get(k);
    if (!run) byKey.set(k, (run = []));
    run.push(f);
  }
  const groupOf = new Map<T, T[]>();
  for (const [k, run] of byKey) {
    if (run.length < 2) continue;
    if (k.startsWith('listed|')) {
      for (const f of run) groupOf.set(f, run);
      continue;
    }
    if (k.startsWith('oam|')) {
      for (const g of oamTiles(run, extent)) for (const f of g) groupOf.set(f, g);
      continue;
    }
    const vantor = run[0].collection === 'vantor-opendata';
    const gap = vantor ? VANTOR_GAP : PLANET_GAP;
    const time = (f: T) => Date.parse(f.date);
    run.sort((a, b) => time(a) - time(b));
    let group: T[] = [];
    const close = () => {
      if (group.length > 1) for (const f of group) groupOf.set(f, group);
    };
    for (const f of run) {
      const prev = group[group.length - 1];
      const joins = prev && time(f) - time(prev) <= gap && (!vantor || group.some((g) => touches(extent(g), extent(f))));
      if (!joins) {
        close();
        group = [];
      }
      group.push(f);
    }
    close();
  }
  const out: T[][] = [];
  const placed = new Set<T[]>();
  for (const f of list) {
    const g = groupOf.get(f);
    if (!g) out.push([f]);
    else if (!placed.has(g)) {
      placed.add(g);
      out.push(g);
    }
  }
  return out;
}
