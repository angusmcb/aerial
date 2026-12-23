import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
after(() => server.close());
const { groupCaptures, planetSatellite, catalogId } = await server.ssrLoadModule('/src/app/captures.ts');

const planet = (id, date, folder = 'maldives/post-event/pelican-2026-12-14') => ({
  id, collection: 'planet-opendata', sensor: 'pelican', date,
  cogUrl: `https://data.source.coop/planet/disasterdata/${folder}/items/${id}/${id}_visual.tif`,
});
const vantor = (id, sensor, date, folder = 'DRC-Ebola-May-2026') => ({
  id, collection: 'vantor-opendata', sensor, date, cogUrl: `https://vantor-opendata.s3.amazonaws.com/events/${folder}/${id}.tif`,
});
const ids = (groups) => groups.map((g) => g.map((f) => f.id));

test('Planet satellites come from the item ID, SkySat without its detector', () => {
  assert.equal(planetSatellite('20261214_054021_74_300b'), '300b');
  assert.equal(planetSatellite('20260810_153208_03_256c'), '256c');
  assert.equal(planetSatellite('20261119_053237_65_2570'), '2570');
  assert.equal(planetSatellite('20231021_153247_ssc1d3_0011'), 'ssc1');
  assert.equal(planetSatellite('20261105_091945_ssc8_u0001'), 'ssc8');
  assert.equal(planetSatellite('B1100011008C4C10'), null);
});

test('a Planet strip is one group, in time order, placed where its first scene is listed', () => {
  const list = [
    planet('20261214_054027_20_300b', '2026-12-14T05:40:27.21Z'),
    planet('20261213_055130_82_3010', '2026-12-13T05:51:30.82Z'),
    planet('20261214_054025_83_300b', '2026-12-14T05:40:25.83Z'),
    planet('20261214_054024_47_300b', '2026-12-14T05:40:24.47Z'),
    planet('20261213_055129_33_3010', '2026-12-13T05:51:29.33Z'),
  ];
  assert.deepEqual(ids(groupCaptures(list, () => undefined)), [
    ['20261214_054024_47_300b', '20261214_054025_83_300b', '20261214_054027_20_300b'],
    ['20261213_055129_33_3010', '20261213_055130_82_3010'],
  ]);
});

test('Planet scenes stay apart across a gap, another satellite or another delivery', () => {
  const list = [
    planet('20261214_054021_74_300b', '2026-12-14T05:40:21Z'),
    planet('20261214_054030_00_300b', '2026-12-14T05:40:30Z'), // 9 s later
    planet('20261214_054022_00_3010', '2026-12-14T05:40:22Z'), // another satellite
    planet('20261214_054023_00_300b', '2026-12-14T05:40:23Z', 'maldives/pre-event/pelican-2026-12-14'),
  ];
  assert.equal(groupCaptures(list, () => undefined).length, 4);
});

test('Vantor strips from one pass group only where they touch', () => {
  const box = { A: [30.33, 1.46, 30.51, 2.06], B: [30.19, 1.46, 30.36, 2.04], C: [31.5, 1.4, 31.7, 2.0] };
  const list = [
    vantor('A', 'WV02', '2026-05-26T08:20:11Z'),
    vantor('B', 'WV02', '2026-05-26T08:20:23Z'),
    vantor('C', 'WV02', '2026-05-26T08:20:30Z'), // close in time, far away
    vantor('D', 'LG01', '2026-05-26T08:20:15Z'),
  ];
  assert.deepEqual(ids(groupCaptures(list, (f) => box[f.id])), [['A', 'B'], ['C'], ['D']]);
});

test('OAM tiles with one catalog ID join across uploads, titles and dates', () => {
  const next = (f) => [f.id === 'a' ? 0 : 1, 0, f.id === 'a' ? 1 : 2, 1];
  const list = [oam('a'), oam('b', { upload: '59b5', title: 'DG 1020010066549D00 South', date: '2017-09-10T00:00:00Z' })];
  assert.equal(groupCaptures(list, next).length, 1);
  assert.equal(groupCaptures([oam('a'), oam('b', { title: '1030010056892D00' })], next).length, 2);
  assert.equal(catalogId({ collection: 'openaerialmap', title: 'Maxar 1040010051B60600 Belize' }), '1040010051B60600');
  assert.equal(catalogId({ collection: 'openaerialmap', title: 'Vantor LG03 Image B130001101BF9600' }), 'B130001101BF9600');
  assert.equal(catalogId({ collection: 'openaerialmap', title: 'Hurricane Irma' }), null);
});

test('listed captures group exactly as listed, whatever the rules say', () => {
  const far = () => [0, 0, 1, 1];
  const listed = (f) => ({ a: 'X', c: 'X', b: 'Y' })[f.id];
  const list = [oam('a'), oam('b'), oam('c', { upload: '59b5', title: 'R1C2' }), oam('d')];
  assert.deepEqual(ids(groupCaptures(list, far, listed)), [['a', 'c'], ['b'], ['d']]);
});

const oam = (id, o = {}) => ({
  id, collection: 'openaerialmap', sensor: 'WorldView-2', date: '2017-09-09T00:00:00Z', title: '1020010066549D00', gsd: 0.49,
  ...o, cogUrl: `https://oin-hotosm-prod.s3.us-east-1.amazonaws.com/${o.upload ?? '59b4'}/0/${id}.tif`,
});

test('OAM tiles of one upload group where they touch, at one resolution', () => {
  const box = { a: [0, 0, 1, 1], b: [1, 0, 2, 1], c: [2, 0, 3, 1], far: [9, 9, 10, 10], half: [0, 1, 1, 2] };
  const list = [oam('a'), oam('b'), oam('c'), oam('far'), oam('half', { gsd: 0.98 })];
  assert.deepEqual(ids(groupCaptures(list, (f) => box[f.id])), [['a', 'b', 'c'], ['far'], ['half']]);
});

test('OAM images stay apart across uploads, titles or dates, and copies of one outline', () => {
  const box = () => [0, 0, 1, 1];
  const next = (f) => [f.id === 'a' ? 0 : 1, 0, f.id === 'a' ? 1 : 2, 1];
  const plain = (id, o = {}) => oam(id, { title: 'Hurricane Irma', ...o });
  assert.equal(groupCaptures([plain('a'), plain('b', { upload: '59b5' })], next).length, 2);
  assert.equal(groupCaptures([plain('a'), plain('b', { title: 'other' })], next).length, 2);
  assert.equal(groupCaptures([plain('a'), plain('b', { date: '2017-09-10T00:00:00Z' })], next).length, 2);
  assert.equal(groupCaptures([oam('a'), oam('b')], box).length, 2);
  assert.equal(groupCaptures([oam('a'), oam('b')], next).length, 1);
});

// ---------- drone surveys ----------
const { seriesTitle, producerWords, surveyName, isSurvey } = await server.ssrLoadModule('/src/app/captures.ts');
const drone = (id, date, o = {}) => ({
  id, collection: 'openaerialmap', sensor: 'Wingtra Sony RX1R II', date: `${date}T10:00:00Z`, title: id, gsd: 0.06,
  provider: 'HOT ESA HUB', ...o, cogUrl: `https://oin-hotosm-prod.s3.us-east-1.amazonaws.com/${o.upload ?? id}/0/${id}.tif`,
});
// Squares in a row, 0.01° each, touching.
const row = (k) => [k * 0.01, 0, (k + 1) * 0.01, 0.01];

test('flights of one drone survey join across uploads, producer spellings and days', () => {
  const list = [
    drone('Kakuma Mission 10A Flight 01', '2022-11-14'),
    drone('Kakuma_Mission12A_Flight_02', '2022-11-16', { provider: 'Humanitarian OpenstreetMap Team- ESA HUB' }),
    drone('Kalobei Mission 15A', '2022-11-23', { provider: 'HOT' }),
    drone('Kakuma Mission 17A Flight 1', '2022-11-22', { provider: 'ESA Hub' }),
  ];
  // "ESA Hub" and "HOT" share no word, but both share one with the others.
  const box = { [list[0].id]: row(0), [list[1].id]: row(1), [list[2].id]: row(2), [list[3].id]: [0.01, 0.01, 0.02, 0.02] };
  const groups = groupCaptures(list, (f) => box[f.id]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((f) => f.date.slice(0, 10)), ['2022-11-14', '2022-11-16', '2022-11-22', '2022-11-23']);
  assert.ok(isSurvey(groups[0]));
  assert.equal(surveyName(groups[0]), 'Kakuma');
});

test('drone images stay apart when far in time, unrelated producers, apart, or coarser', () => {
  const two = (b, o = {}) => groupCaptures([drone('Site A', '2022-11-14'), drone('Site B', '2022-11-14', o)], (f) => (f.id === 'Site A' ? row(0) : b)).length;
  assert.equal(two(row(1)), 1);
  assert.equal(two(row(1), { date: '2022-12-14' }), 2); // a month later
  assert.equal(two(row(1), { provider: 'Tayyar Sukru Cansizoglu' }), 2);
  assert.equal(two(row(3)), 2); // not touching
  assert.equal(two(row(1), { gsd: 0.15 }), 2); // not the same resolution
  assert.equal(two(row(1), { gsd: 0.5 }), 2); // not drone imagery
});

test('a survey spans at most three weeks of flights a week apart', () => {
  const list = [0, 6, 12, 18, 24].map((d, k) => drone(`Flight ${k}`, `2022-11-${String(1 + d).padStart(2, '0')}`, { title: `Area ${'abcde'[k]}` }));
  const box = Object.fromEntries(list.map((f, k) => [f.id, row(k)]));
  assert.deepEqual(groupCaptures(list, (f) => box[f.id]).map((g) => g.length), [4, 1]);
});

test('a numbered grid flown square by square over two years is one survey', () => {
  const producer = '“Commission for Lands (COLA) ; Revolutionary Government of Zanzibar (RGoZ)”';
  const list = [
    drone('a', '2016-03-28', { title: 'U_001_V1', provider: producer }),
    drone('b', '2016-09-13', { title: 'U_002_V1.1', provider: encodeURIComponent(producer) }),
    drone('c', '2017-07-04', { title: 'U_003_V1', provider: producer, gsd: 0.024 }), // another resolution, same series
    drone('d', '2017-07-04', { title: 'Stone Town Test 1', provider: producer }),
  ];
  const groups = groupCaptures(list, (f) => row({ a: 0, b: 1, c: 2, d: 3 }[f.id]));
  assert.deepEqual(ids(groups), [['a', 'b', 'c'], ['d']]);
  assert.equal(surveyName(groups[0]), null); // "U_001": no name to give
});

test('a series never joins two visits to the same ground', () => {
  const list = [drone('a', '2023-01-01', { title: 'Park 1' }), drone('b', '2024-06-01', { title: 'Park 2' })];
  const box = { a: [0, 0, 0.01, 0.01], b: [0.001, 0, 0.011, 0.01] }; // 90% of the same ground
  assert.equal(groupCaptures(list, (f) => box[f.id]).length, 2);
  box.b = row(1); // next door: one series
  assert.equal(groupCaptures(list, (f) => box[f.id]).length, 1);
});

test("a mosaic of a survey's flights stays apart from them; a strip holding one short flight joins", () => {
  const p = { provider: 'World Bank, V-TOL Aerospace' };
  const flights = [0, 1, 2, 3].map((k) => drone(`TC-Gita-2018_UAV4R_Flight${k + 1}`, '2018-02-23', p));
  const mosaic = drone('Tongatapu Post TC Gita Mosaic', '2018-02-21', { ...p, gsd: 0.074 });
  const box = (f) => (f === mosaic ? [0, 0, 0.04, 0.01] : row(flights.indexOf(f)));
  assert.deepEqual(groupCaptures([mosaic, ...flights], box).map((g) => g.length), [1, 4]);
  // A long strip's box over one short flight (Kakuma 10A Flight 01): still one survey.
  const strip = drone('Mission 10B Flight 02', '2022-11-14');
  const short = drone('Mission 10A Flight 01', '2022-11-14');
  assert.equal(groupCaptures([strip, short], (f) => (f === strip ? [0, 0, 0.04, 0.01] : [0.01, 0, 0.02, 0.01])).length, 1);
});

test('series titles: numbers vary, years and dates do not', () => {
  assert.equal(seriesTitle('U_047_V1.1'), 'u #');
  assert.equal(seriesTitle('P_119_V0'), 'p #');
  assert.equal(seriesTitle('Kakuma Mission 10A Flight 02'), 'kakuma mission #a flight #');
  assert.equal(seriesTitle('DT58304_epsg4326geotiff.tif'), 'dt# epsg#geotiff');
  assert.notEqual(seriesTitle('Survey 2021 3'), seriesTitle('Survey 2023 3'));
  assert.equal(seriesTitle('Waterview Wetlands 1 12/06/2024'), '');
  assert.equal(seriesTitle('m1 12feb22 rupnagar khal'), '');
  assert.equal(seriesTitle('Niederdorf park'), ''); // no number
  assert.equal(seriesTitle('12_34'), ''); // nothing but numbers
});

test('producer spellings share a word', () => {
  const share = (a, b) => [...producerWords(a)].some((w) => producerWords(b).has(w));
  assert.ok(share('HOTOSM', 'Humanitarian OpenstreetMap Team- ESA HUB'));
  assert.ok(share('ESA Hub', 'HOT ESA HUB'));
  assert.ok(!share('ESA Hub', 'HOT'));
  assert.ok(share('%E2%80%9CCommission%20for%20Lands%20(COLA)', '“Commission for Lands (COLA)'));
});

test('a survey is led by a scene near its middle, not a stray with a mistyped year', () => {
  const list = [
    drone('Mission 8 Flight 3', '2021-11-22', { title: 'Mission 8 Flight 3' }), // 2022, mistyped
    drone('Mission 8 Flight 2', '2022-11-22', { title: 'Mission 8 Flight 2' }),
    drone('Mission 9 Flight 1', '2022-11-21', { title: 'Mission 9 Flight 1' }),
  ];
  const box = { 'Mission 8 Flight 3': row(0), 'Mission 8 Flight 2': row(1), 'Mission 9 Flight 1': row(2) };
  assert.deepEqual(ids(groupCaptures(list, (f) => box[f.id])), [['Mission 9 Flight 1', 'Mission 8 Flight 3', 'Mission 8 Flight 2']]);
});
