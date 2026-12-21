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
