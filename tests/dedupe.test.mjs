import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
after(() => server.close());
const { dedupe } = await server.ssrLoadModule('/src/app/oam.ts');

const planet = (id) => ({
  id, collection: 'planet-opendata', provider: 'Planet Labs PBC',
  title: `Floods, Dar es Salaam, Tanzania (December 2026) - ${id}`,
  cogUrl: `https://data.source.coop/planet/disasterdata/x/items/${id}/${id}_visual.tif`,
});
const oamCopy = (uuid, id, title = id) => ({
  id: uuid, collection: 'openaerialmap', provider: 'Planet Labs PBC', title,
  cogUrl: `https://oin-hotosm-temp.s3.us-east-1.amazonaws.com/x/0/${uuid}/cog-${id}_visual.tif`,
});

test('Planet scenes also uploaded to OAM are listed once, as the Planet original', () => {
  const list = [
    oamCopy('a', '20261118_040833_ssc12_u0001'),
    planet('20261118_040833_ssc12_u0001'),
    planet('20261207_074544_39_2571'),
    oamCopy('b', '20261207_074516_42_2544', 'Some other title'), // matched by file name
    planet('20261207_074516_42_2544'),
  ];
  const { kept, hidden } = dedupe(list);
  assert.deepEqual(kept.map((f) => f.id), ['20261118_040833_ssc12_u0001', '20261207_074544_39_2571', '20261207_074516_42_2544']);
  assert.deepEqual(kept[0].alsoIn.map((f) => f.id), ['a']);
  assert.deepEqual(hidden.map((f) => f.id), ['a', 'b']);
});

test('OAM uploads not credited to Planet are left alone', () => {
  const other = { ...oamCopy('c', '20261118_040833_ssc12_u0001'), provider: 'Someone' };
  const { kept } = dedupe([other, planet('20261118_040833_ssc12_u0001')]);
  assert.equal(kept.length, 2);
});

test('A Planet copy on OAM is left out even when its original is not in the list', () => {
  const { kept, hidden } = dedupe([oamCopy('d', '20261218_075217_89_300b'), planet('20261207_074544_39_2571')]);
  assert.deepEqual(kept.map((f) => f.id), ['20261207_074544_39_2571']);
  assert.deepEqual(hidden.map((f) => f.id), ['d']);
});

test('Planet scene IDs are found inside longer titles', () => {
  const list = [
    oamCopy('e', '20260826_050125_99_255f', '[Post] 20260826_050125_99_255f'),
    { ...oamCopy('f', '20260527_053217_72_254a', '[PRE 2026 Nepal Flash Floods] 20260527_053217_72_254a'), cogUrl: 'https://x/6a41.tif' },
    planet('20260826_050125_99_255f'),
  ];
  const { kept, hidden } = dedupe(list);
  assert.deepEqual(kept.map((f) => f.id), ['20260826_050125_99_255f']);
  assert.deepEqual(hidden.map((f) => f.id).sort(), ['e', 'f']);
});

test('Older Planet uploads without a scene ID stay', () => {
  const beirut = { id: 'g', collection: 'openaerialmap', provider: 'Planet Labs', title: 'Planet - Port Beirut - 20200805T083844Z', cogUrl: 'https://x/5f33.tif' };
  assert.deepEqual(dedupe([beirut]).kept.map((f) => f.id), ['g']);
});

const upload = (id, o = {}) => ({
  id, collection: 'openaerialmap', provider: 'HOT ESA HUB', title: id, date: '2022-11-10T10:00:00Z', fileSize: 1000,
  cogUrl: `https://oin-hotosm-prod.s3.us-east-1.amazonaws.com/${id}/0/${id}.tif`, ...o,
});

test('an OAM image uploaded twice is listed once, under its earlier capture date', () => {
  const box = () => [0, 0, 1, 1];
  const later = upload('b', { date: '2023-08-25T00:00:00Z' }); // the upload date as capture date; same file
  const { kept, hidden } = dedupe([later, upload('a')], box);
  assert.deepEqual(kept.map((f) => f.id), ['a']);
  assert.deepEqual(kept[0].alsoIn.map((f) => f.id), ['b']);
  assert.deepEqual(hidden.map((f) => f.id), ['b']);
  // Versions of one grid square.
  const v = dedupe([upload('U_047_V1', { date: '2016-10-06T00:00:00Z', fileSize: 5 }), upload('U_047_V1.1', { date: '2017-01-22T00:00:00Z' })], box);
  assert.deepEqual(v.kept.map((f) => f.id), ['U_047_V1']);
  // Without boxes, nothing to compare.
  assert.equal(dedupe([later, upload('a')]).kept.length, 2);
});

test('a site flown again on the same plan is not a copy', () => {
  const box = () => [0, 0, 1, 1];
  const list = [upload('Park', { date: '2023-06-09T00:00:00Z', fileSize: 1 }), upload('Park', { id: 'p2', date: '2025-01-18T00:00:00Z', fileSize: 2 })];
  assert.equal(dedupe(list, box).kept.length, 2);
  assert.equal(dedupe([upload('a'), upload('b')], (f) => (f.id === 'a' ? [0, 0, 1, 1] : [0.5, 0, 1.5, 1])).kept.length, 2);
});

test('two versions of one grid square are one image, even with an edge moved', () => {
  const box = (f) => (f.id === 'U_068_V1' ? [39.1921, -6.0416, 39.2053, -6.0145] : [39.1915, -6.0416, 39.2053, -6.0145]);
  const { kept } = dedupe([upload('U_068_V1', { date: '2016-09-09T00:00:00Z', fileSize: 1 }), upload('U_068_V1.1', { date: '2016-09-10T00:00:00Z', fileSize: 2 })], box);
  assert.deepEqual(kept.map((f) => f.id), ['U_068_V1']);
});
