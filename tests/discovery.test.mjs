import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { displayTitle, fromTileProps, searchWords, searchHaystack, haystackHas, fmtBytes, fmtGsd, DEFAULT_FILTERS } =
  await server.ssrLoadModule('/src/app/oam.ts');
const { nearby } = await server.ssrLoadModule('/src/app/nearby.ts');

test('search preserves non-Latin vowel marks and accepts accents and unspaced names', () => {
  const title = 'São_Paulo · Straße · 東京都新宿区 · काली';
  const hay = searchHaystack({ title });
  for (const q of ['Sao Paulo', 'STRASSE', '新宿', 'काली']) {
    assert.ok(searchWords(q).every(w => haystackHas(hay, w)), q);
  }
  assert.notDeepEqual(searchWords('काली'), searchWords('कल'));
  assert.equal(haystackHas(searchHaystack({ title: 'Mangomarca' }), 'goma'), false);
});

test('export noise is hidden while original IDs and tile numbers remain available', () => {
  const title = '07Feb22_M2_Parise_Road_Khal_transparent_mosaic_group1_29.tif';
  const f = fromTileProps({ title });
  assert.equal(displayTitle(f), '07Feb22 M2 Parise Road Khal');
  assert.equal(f.title, title);
  assert.ok(haystackHas(searchHaystack({ title }), 'group1'));
  assert.equal(displayTitle(fromTileProps({ title: 'Goma_mosaic_12.tif' })), 'Goma mosaic 12');
  assert.match(displayTitle(fromTileProps({ title: 'Task of 2018-08-09T14:38:43.986Z' })), /^Survey .*UTC$/);
});

test('resolution and file size use the same decimal conventions', () => {
  const decimal = (2).toLocaleString(undefined, { minimumFractionDigits: 1 });
  assert.equal(fmtBytes(2 * 1024 ** 3), decimal + ' GB');
  assert.equal(fmtGsd(2), decimal + ' m');
});

test('nearby excludes visible and filtered images and crosses the date line', () => {
  const entry = (_id, x, gsd = 0.1) => ({ props: { _id, gsd }, bbox: [x, 0, x, 0] });
  const result = nearby([entry('here', 179), entry('west', 170), entry('east', -179),
    entry('coarse', 179, 5)], { lng: 179, lat: 0 }, DEFAULT_FILTERS, new Set(['here']));
  assert.deepEqual(result.map(h => h.props._id), ['east', 'west']);
  assert.equal(Math.round(result[0].km), 222);
});
