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

//
// - OAM drone surveys (surveyGroups): a survey is uploaded as one file per
//   flight or per grid square, often under several producer spellings and
//   inconsistent titles. Around Kakuma, 90 flights of one November 2022
//   survey were 90 cards; Zanzibar's 2016-2018 mapping, a grid of 3 km
//   squares flown one at a time, about 480.

export type Bbox = [number, number, number, number];

export interface CaptureScene {
  id: string;
  collection: string;
  sensor: string;
  date: string; // ISO capture time
  cogUrl: string | null;
  title?: string;
  gsd?: number | null;
  provider?: string;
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

// ---------- drone surveys ----------
//
// Two OAM images at drone resolution are of one survey when their outlines
// touch, their producers share a word, and either
// - they were captured within 7 days of each other at about the same
//   resolution (the group's dates spanning no more than 3 weeks), or
// - their titles are one numbered series ("U_047_V1.1" and "U_112_V1" are
//   both "u #"), however far apart their dates: a grid flown square by
//   square over two years. Not when the title holds a date (that names a
//   visit), and not where it would put two visits to the same ground
//   together: one image covering most of another's area on another day.
// Tested on all 14,662 drone-resolution items in OAM's STAC (December 2026):
// 8,348 entries instead. Kakuma comes out as Kalobeyei (37 flights) and
// Kakuma camp (53); Zanzibar as Unguja (231 squares) and Pemba (116).

export const SURVEY_GSD = 0.2; // m: drone imagery; aircraft and satellite are coarser
const SURVEY_DAYS = 7;
const SURVEY_SPAN = 21;
const SURVEY_TOUCH = 0.0005; // degrees: about 50 m
const SURVEY_GSD_RATIO = 1.5;
const REVISIT = 0.8; // of the smaller image's box, on another day: the same ground flown again
const HOLDS = 4; // times a flight's box, holding most of it: an image over that flight, not beside it
const MOSAIC_OF = 3; // flights an image holds to be their mosaic
const DAY = 86_400_000;

const STOP = new Set(['the', 'of', 'and', 'de', 'la', 'del', 'team', 'for', 'in', 'uav', 'drone', 'gis', 'unknown', 'none']);
/** A producer's words, its spellings brought together ("HOTOSM", "Humanitarian
 * OpenStreetMap Team - ESA HUB" and "HOT ESA HUB" share "hot"). */
export function producerWords(provider: string | undefined): Set<string> {
  let s = provider ?? '';
  try {
    s = decodeURIComponent(s);
  } catch {
    // not encoded
  }
  s = s.toLowerCase().replace(/humanitarian\s*open\s*street\s*map(\s*team)?/g, 'hot').replace(/hotosm/g, 'hot');
  return new Set((s.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)));
}

const MONTH = /(?<![a-z])(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?![a-z])/;
const DATE = /\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}|(?:19|20)\d\d[01]\d[0-3]\d/;
/** A title as a numbered series ("U_047_V1.1" → "u #"), or '' if it can't
 * name one: no number, nothing else, or a date (a visit, not a square). */
export function seriesTitle(title: string | undefined): string {
  let t = (title ?? '').trim().toLowerCase().replace(/\.(tiff?|jpe?g|png)$/, '');
  t = t.replace(/[\s_-]*v\d+(\.\d+)*$/, ''); // version suffix
  if (DATE.test(t) || MONTH.test(t)) return '';
  // Years stay: "Survey 2021" and "Survey 2023" are two surveys.
  t = t.replace(/(?<!\d)(?:19|20)\d\d(?!\d)/g, (y) => 'y' + [...y].map((c) => String.fromCharCode(97 + +c)).join(''));
  t = t.replace(/\d+/g, '#').replace(/[\s_-]+/g, ' ').trim();
  return t.includes('#') && /\p{L}/u.test(t.replace(/#/g, '')) ? t : '';
}

const area = (b: Bbox) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const overlap = (a: Bbox, b: Bbox) =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
/** Two boxes that are nearly one (a copy, or one image uploaded twice). */
export const sameBox = (a: Bbox, b: Bbox, enough = 0.97) => {
  const i = overlap(a, b);
  return i / (area(a) + area(b) - i) > enough;
};
const unversioned = (t: string | undefined) => (t ?? '').trim().toLowerCase().replace(/[\s_-]*v\d+(\.\d+)*$/, '');
/** Two versions of one image: titles the same but for a version suffix
 * ("U_068_V1", "U_068_V1.1"), boxes nearly the same; reprocessing can move
 * an edge (U_068's two versions overlap 0.957). */
export const versions = (a: { title?: string }, b: { title?: string }, ba: Bbox, bb: Bbox) =>
  a.title !== b.title && unversioned(a.title) === unversioned(b.title) && sameBox(ba, bb, 0.9);

/** These scenes are a drone survey (not one satellite capture). */
export function isSurvey(scenes: CaptureScene[]): boolean {
  return scenes.length > 1 && scenes.every((f) => f.collection === 'openaerialmap' && !!f.gsd && f.gsd <= SURVEY_GSD && !catalogId(f));
}

const FLIGHT_WORDS = new Set(['and', 'the', 'of', 'de', 'del', 'la', 'mission', 'flight', 'flights', 'part', 'block', 'zone', 'area', 'tile', 'task', 'grid', 'ortho', 'orthomosaic', 'mosaic', 'survey']);
/** A survey's name: the words most of its titles share ("Kakuma Mission 10A
 * Flight 01", "Kakuma_Mission12B_Flight_02" → "Kakuma"), or null. */
export function surveyName(scenes: CaptureScene[]): string | null {
  const seen = new Map<string, { n: number; as: string; at: number }>();
  scenes.forEach((f, k) => {
    const words = (f.title ?? '').split(/[^\p{L}]+/u).filter((w) => w.length > 2 && !FLIGHT_WORDS.has(w.toLowerCase()));
    for (const w of new Set(words.map((w) => w.toLowerCase()))) {
      const s = seen.get(w);
      if (s) s.n++;
      else seen.set(w, { n: 1, as: words.find((x) => x.toLowerCase() === w)!, at: k * 100 + words.findIndex((x) => x.toLowerCase() === w) });
    }
  });
  const common = [...seen.values()].filter((s) => s.n >= scenes.length / 2).sort((a, b) => a.at - b.at);
  return common.length ? common.map((s) => s.as).join(' ') : null;
}

/** Drone-resolution OAM scenes grouped by survey; `joined`: groups already
 * known (tiles of one upload), kept together. Each group in time order
 * but for its first scene (see below). */
function surveyGroups<T extends CaptureScene>(run: T[], extent: (f: T) => Bbox | undefined, joined: T[][]): T[][] {
  const box = run.map(extent);
  const time = run.map((f) => Date.parse(f.date));
  // Calendar days: flights at 15:00 a week after one at 10:00 are a week apart.
  const day = run.map((f) => Math.floor(Date.parse(f.date.slice(0, 10)) / DAY));
  const words = run.map((f) => producerWords(f.provider));
  const series = run.map((f) => seriesTitle(f.title));
  const index = new Map(run.map((f, i) => [f, i]));
  const root = run.map((_, i) => i);
  const members = run.map((_, i) => [i]);
  const lo = [...day];
  const hi = [...day];
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])));
  const join = (a: number, b: number) => {
    let [ra, rb] = [find(a), find(b)];
    if (ra === rb) return;
    if (members[ra].length > members[rb].length) [ra, rb] = [rb, ra];
    root[ra] = rb;
    members[rb].push(...members[ra]);
    members[ra] = [];
    lo[rb] = Math.min(lo[ra], lo[rb]);
    hi[rb] = Math.max(hi[ra], hi[rb]);
  };
  for (const g of joined) {
    const ix = g.map((f) => index.get(f)).filter((i): i is number => i !== undefined);
    for (const i of ix.slice(1)) join(ix[0], i);
  }
  // A visit to ground the other side already has, on another day.
  const revisit = (i: number, j: number) => {
    const a = box[i]!, b = box[j]!;
    return day[i] !== day[j] && overlap(a, b) > REVISIT * Math.min(area(a), area(b)) && !sameBox(a, b) && !versions(run[i], run[j], a, b);
  };
  // Candidate pairs: touching, from producers that could be one. A sweep
  // along longitude keeps it near linear.
  const near: Array<[number, number, number]> = [];
  const held = run.map(() => 0);
  const order = run.map((_, i) => i).filter((i) => box[i] && !Number.isNaN(day[i])).sort((a, b) => box[a]![0] - box[b]![0]);
  for (let x = 0; x < order.length; x++) {
    const i = order[x], a = box[i]!;
    for (let y = x + 1; y < order.length; y++) {
      const j = order[y], b = box[j]!;
      if (b[0] > a[2] + SURVEY_TOUCH) break;
      if (b[1] > a[3] + SURVEY_TOUCH || a[1] > b[3] + SURVEY_TOUCH) continue;
      if (words[i].size && words[j].size && ![...words[i]].some((w) => words[j].has(w))) continue;
      const small = Math.min(area(a), area(b));
      if (Math.max(area(a), area(b)) >= HOLDS * small && overlap(a, b) > REVISIT * small) held[area(a) > area(b) ? i : j]++;
      const gi = run[i].gsd, gj = run[j].gsd;
      const sameRes = !gi || !gj || Math.max(gi, gj) / Math.min(gi, gj) <= SURVEY_GSD_RATIO;
      const days = Math.abs(day[i] - day[j]);
      if (sameRes && days <= SURVEY_DAYS) near.push([days, i, j]);
      // Also a series link, for when the time link would stretch a survey past its span.
      if (series[i] && series[i] === series[j]) near.push([Infinity, i, j]);
    }
  }
  // Closest in time first, so a survey forms before series links reach it.
  near.sort((p, q) => p[0] - q[0]);
  for (const [days, i, j] of near) {
    // An image whose box holds several of the flights is their finished
    // mosaic ("Tongatapu Post TC Gita Mosaic" over its 20 flights): drawn
    // with them, the rougher flights would cover it. A long diagonal
    // strip's box may hold a short flight, but not several.
    if (held[i] >= MOSAIC_OF || held[j] >= MOSAIC_OF) continue;
    const ri = find(i), rj = find(j);
    if (ri === rj) continue;
    if (days !== Infinity) {
      if (Math.max(hi[ri], hi[rj]) - Math.min(lo[ri], lo[rj]) > SURVEY_SPAN) continue;
    } else if (members[ri].some((p) => members[rj].some((q) => revisit(p, q)))) continue;
    join(i, j);
  }
  return members.filter((m) => m.length).map((m) => {
    m.sort((a, b) => time[a] - time[b]);
    // The card shows the first scene (its date, platform, picture): the
    // earliest near the survey's middle, not a stray with a mistyped year
    // ("Kalobeyei Mission 8 and 9 Flight 3", 2021 for 2022, also "satellite").
    const mid = day[m[m.length >> 1]];
    const first = m.findIndex((i) => mid - day[i] <= LEAD_DAYS);
    if (first > 0) m.unshift(...m.splice(first, 1));
    return m.map((i) => run[i]);
  });
}
const LEAD_DAYS = 183;

/**
 * The scenes in `list` grouped by capture (`listed`: the capture a scene is
 * listed in, if any, which overrides the rules above): one array per capture, its scenes
 * in time order (a drone survey led by a scene near its middle), and a scene with no others as an array of one. Groups come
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
  // Drone surveys, taking in the upload tiles grouped above.
  const drone = list.filter(
    (f) => f.collection === 'openaerialmap' && !!f.gsd && f.gsd <= SURVEY_GSD && !listed?.(f) && !catalogId(f),
  );
  if (drone.length > 1) {
    const joined = [...new Set(drone.map((f) => groupOf.get(f)).filter((g): g is T[] => !!g))];
    for (const g of surveyGroups(drone, extent, joined)) if (g.length > 1) for (const f of g) groupOf.set(f, g);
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
