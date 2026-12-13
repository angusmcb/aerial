import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { displayTitle, fromTileProps, searchWords, searchHaystack, haystackHas, fmtBytes, fmtGsd, DEFAULT_FILTERS } =
  await server.ssrLoadModule('/src/app/oam.ts');
const { continentIndex } = await server.ssrLoadModule('/src/app/continents.ts');
const { nearbyZoom } = await server.ssrLoadModule('/src/app/nearby.ts');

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

test('nearby fits two new matching images across the date line, keeping the centre fixed', () => {
  const entry = (_id, x, gsd = 0.1) => ({ props: { _id, gsd }, bbox: [x, 0, x, 0] });
  const entries = [entry('here', 179), entry('west', 177), entry('east', -180), entry('coarse', 179, 5)];
  const zoom = (list, width) => nearbyZoom(list, DEFAULT_FILTERS, new Set(['here']), { lng: 179, lat: 0 }, width, 800, 14);
  assert.equal(zoom(entries, 400), Math.log2(0.39 * 400 * 180 / 512));
  assert.equal(zoom(entries, 800), zoom(entries, 400) + 1);
  assert.equal(zoom([entries[0], entries[3]], 400), null);
});

test('all seven continents resolve across languages independently of the geocoder', () => {
  const regions = continentIndex('en');
  for (const [q, name] of Object.entries({
    afrique: 'Africa', europa: 'Europe', asien: 'Asia', oceanie: 'Oceania',
    'america del norte': 'North America', 'sudamerica': 'South America', antarktis: 'Antarctica',
  })) assert.equal(regions.find(r => r.aliases.has(q))?.name, name);
});
