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
