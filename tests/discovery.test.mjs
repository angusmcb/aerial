import atlas from '../country-masks.json' with { type: 'json' };
import { countryData } from '../country-data.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, plugins: [countryData()], server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { displaySub, displayTitle, fromTileProps, searchWords, searchHaystack, haystackHas, fmtBytes, fmtGsd, DEFAULT_FILTERS } =
  await server.ssrLoadModule('/src/app/oam.ts');
const { continentIndex } = await server.ssrLoadModule('/src/app/continents.ts');
const { nearbyZoom } = await server.ssrLoadModule('/src/app/nearby.ts');

const { countryAtCentre, decodeArcs } = await server.ssrLoadModule('/src/app/country.ts');
const { needsZoomHint } = await server.ssrLoadModule('/src/app/zoom.ts');
const { imageNavigation } = await server.ssrLoadModule('/src/app/navigation.ts');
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
  assert.equal(displayTitle(f), 'M2 Parise Road Khal');
  assert.equal(f.title, title);
  assert.ok(haystackHas(searchHaystack({ title }), 'group1'));
  assert.equal(displayTitle(fromTileProps({ title: 'Goma_mosaic_12.tif' })), 'Goma mosaic 12');
  assert.equal(displayTitle(fromTileProps({ title: 'Task of 2018-08-09T14:38:43.986Z' })), 'Survey');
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

test('dates disappear from display titles without removing survey IDs and phases', () => {
  for (const [title, expected] of [
    ['16 mai FDBT Blé NDVI', 'FDBT Blé NDVI'],
    ['Haiti EQ Jan 21-26 Aerial Survey', 'Haiti EQ Aerial Survey'],
    ['Avenida 31 de Março', 'Avenida 31 de Março'],
    ['24-05-17 Fordham', 'Fordham'], ['Macon October 20, 2023', 'Macon'],
    ['Dandora Mar-Apr 2026', 'Dandora'], ['Lac 12 février 2020', 'Lac'],
    ['Santa Bárbara (15-09-2017) 1/2', 'Santa Bárbara 1/2'],
    ['東京2024年5月1日', '東京'], ['20160313_Stevens_Creek', 'Stevens Creek'],
    ['TASTA_UTM32_NN54_14112019_transparent_mosaic_group1', 'TASTA UTM32 NN54'],
    ['Sitio 18MAR2021', 'Sitio'], ['Ridge - 4/27/2025', 'Ridge'],
    ['Maxar 10200100BCB1A500', 'Maxar 10200100BCB1A500'],
    ['AOI 9 - 2024-08-09 - 300ft', 'AOI 9 - 300ft'],
    ['2018-09-02', 'Survey'], ['Mont 2024', 'Mont'],
  ]) assert.equal(displayTitle(fromTileProps({ title })), expected, title);
  assert.equal(displayTitle(fromTileProps({ collection: 'vantor-opendata',
    title: 'Nepal-Flooding-Aug-2026 - [POST] Vantor WV03 Image B0400011009ECD10' })), 'Nepal Flooding (post-event)');
  assert.equal(displayTitle(fromTileProps({ collection: 'planet-opendata',
    title: 'Gasa, Bhutan (October 2026) - 20261114_010350_ssc12_u0001' })), 'Gasa, Bhutan');
});

test('zoom emphasis follows visible image bounds as the map moves', () => {
  const hint = (x, y, size) => needsZoomHint([
    { x, y }, { x: x + size, y }, { x, y: y + size }, { x: x + size, y: y + size },
  ], 1000, 800);
  assert.equal(hint(100, 100, 500), false);
  assert.equal(hint(100, 100, 200), false); // exactly 5%
  assert.equal(hint(100, 100, 199), true);
  assert.equal(hint(980, 100, 500), true);
  assert.equal(hint(-600, -600, 500), true);
  assert.equal(hint(-500, -500, 2000), false);
});

test('fitted satellite strips lose emphasis while small or clipped strips retain it', () => {
  const hint = (x, y, w, h) => needsZoomHint([{ x, y }, { x: x + w, y: y + h }], 1200, 800);
  // On phones the map grows from 52% to 72% of the screen during fit.
  assert.equal(needsZoomHint([{ x: 185, y: 145 }, { x: 206, y: 464 }], 390, 608), false);
  assert.equal(hint(578, 60, 44, 680), false);
  assert.equal(hint(60, 388, 1080, 24), false);
  assert.equal(hint(590, 250, 20, 300), true);
  assert.equal(hint(-40, 60, 44, 680), true);
  assert.equal(hint(1250, 60, 44, 680), true);
});

test('country pills use the centre and omit offshore or ambiguous bounds', () => {
  assert.equal(countryAtCentre([22.3279, 3.47445, 22.43024, 5.0076]), 'Central African Rep.');
  assert.equal(countryAtCentre([27.65269, 1.98246, 27.75459, 3.01098]), 'Dem. Rep. Congo');
  assert.equal(countryAtCentre([-0.15, 51.49, -0.1, 51.53]), 'United Kingdom');
  assert.equal(countryAtCentre([5.8, 50.8, 7.8, 50.9]), 'Germany');
  assert.equal(countryAtCentre([-31, 0, -30, 1]), undefined);
  assert.equal(countryAtCentre([-179, 48, 179, 49]), undefined);
});

test('packed boundaries preserve islands, enclaves, and high grid coordinates', () => {
  const at = (x, y) => countryAtCentre([x, y, x, y]);
  assert.equal(at(174.77, -41.29), 'New Zealand');
  assert.equal(at(27.48, -29.31), 'Lesotho');
  assert.equal(at(25.75, -28.74), 'South Africa');
  assert.equal(at(-21.94, 64.14), 'Iceland');
  assert.equal(at(30, -85), undefined);
});

test('local offsets preserve every atlas coordinate without overflow', () => {
  const arcs = decodeArcs();
  assert.equal(arcs.length, atlas.arcs.length);
  assert.ok(arcs.every(a => a.points instanceof Uint16Array));
  arcs.forEach(({ x0, y0, points }, id) => {
    let x = 0, y = 0;
    assert.equal(points.length, atlas.arcs[id].length * 2);
    atlas.arcs[id].forEach(([dx, dy], i) => {
      x += dx;
      y += dy;
      assert.equal(x0 + points[i * 2], x);
      assert.equal(y0 + points[i * 2 + 1], y);
    });
  });
});

test('coastal images and Maldivian islands gain pills while offshore Panama stays blank', () => {
  assert.equal(countryAtCentre([-6.050301, 52.893029, -6.047463, 52.894582]), 'Ireland');
  assert.equal(countryAtCentre([-77.347048, 4.803967, -77.341837, 4.808867]), 'Colombia');
  assert.equal(countryAtCentre([73.044014, 6.560511, 73.058706, 6.582449]), 'Maldives');
  assert.equal(countryAtCentre([-80.419784, 7.207997, -80.326338, 7.287284]), undefined);
});

test('overlapping buffers leave the Øresund channel blank and preserve both shores', () => {
  const at = x => countryAtCentre([x, 56.04, x, 56.04]);
  assert.equal(at(12.60), 'Denmark');
  assert.equal(at(12.65), undefined);
  assert.equal(at(12.71), 'Sweden');
});

test('bay shortcuts recover coastal strips without assigning the Peru scene to Ecuador', () => {
  assert.equal(countryAtCentre([-81.200795, 7.630887, -81.041074, 7.736081]), 'Panama');
  assert.equal(countryAtCentre([99.659797, -0.518658, 99.762139, 0.022681]), 'Indonesia');
  assert.equal(countryAtCentre([-80.739743, -3.626704, -80.396394, -3.384690]), undefined);
});

test('compact provider credits keep the original catalogue metadata', () => {
  const planet = fromTileProps({ collection: 'planet-opendata', provider: 'Planet Labs PBC' });
  assert.equal(displaySub(planet), 'Unknown date · Planet Labs');
  assert.equal(planet.provider, 'Planet Labs PBC');
  const vantor = fromTileProps({ collection: 'vantor-opendata', provider: 'Vantor',
    title: 'Floods - [POST] Vantor WV03 Image B140001101440E10' });
  assert.equal(displaySub(vantor), 'Unknown date · Vantor WV03');
  assert.equal(displaySub({ ...planet, provider: 'Other PBC' }), 'Unknown date · Other PBC');
});

test('Maxar credits and IDs give way to place, event and phase', () => {
  const provider = 'Maxar Open Data Program';
  for (const [title, expected] of [
    ['Maxar GeoEye-1 2021-10-01 1050010027682F00 - Madagascar (TS Ana/Batsirai pre-event)',
      'Madagascar · Tropical Storm Ana/Batsirai (pre-event)'],
    ['Maxar 104001009D358600 Helene', 'Hurricane Helene'],
    ['Brazil Floods 2024 - Maxar 105001003AC84300', 'Brazil Floods'],
    ['Maxar 10300500CFF91800 Morocco pre-event', 'Morocco (pre-event)'],
    ['SG_Dakar_20Q1_V0_R2C5', 'Dakar · R2C5 (2020Q1, v0)'],
    ['Sagaing_post2025Earthquake_MaxarODP_50cm', 'Sagaing (after earthquake)'],
    ['Maxar - 1030010090048000', 'WorldView-2 scene · …90048000'],
    ['Maxar 2019 Kingston Mosaic', 'Kingston Mosaic'],
  ]) {
    const props = { title, provider, sensor: 'WV02' };
    const f = fromTileProps(props);
    assert.equal(displayTitle(f), expected);
    assert.equal(f.title, title);
    const hay = searchHaystack(props);
    for (const word of searchWords(title + ' ' + expected)) assert.ok(haystackHas(hay, word), word);
  }
  assert.equal(displayTitle(fromTileProps({ provider: 'Maxar', title: '104001008314FC00' })),
    'Satellite scene · …8314FC00');
});

test('all sources capitalise only the first letter after title cleanup', () => {
  for (const [collection, provider, title, expected] of [
    ['openaerialmap', 'Local', 'école_UAV_mosaic.tif', 'École UAV'],
    ['openaerialmap', 'Maxar', 'Maxar 10300500CFF91800 morocco pre-event', 'Morocco (pre-event)'],
    ['planet-opendata', 'Planet Labs', '“river delta”', '“River delta”'],
    ['vantor-opendata', 'Vantor', 'nepal-Flooding - [POST] Vantor WV03 Image B0400011009ECD10', 'Nepal Flooding (post-event)'],
    ['openaerialmap', 'Local', '12 — río de la Plata', '12 — Río de la Plata'],
    ['openaerialmap', 'Local', '東京 UAV', '東京 UAV'],
  ]) {
    const f = fromTileProps({ collection, provider, title });
    assert.equal(displayTitle(f), expected);
    assert.equal(f.title, title);
  }
});

test('image navigation follows the entire sorted view beyond the first page', () => {
  const view = Array.from({ length: 125 }, (_, i) => ({ id: String(125 - i) }));
  assert.deepEqual(imageNavigation(view, '26'), {
    label: 'Image 100 of 125 in view', previous: view[98], next: view[100],
  });
  assert.equal(imageNavigation(view, '125').previous, undefined);
  assert.equal(imageNavigation(view, '1').next, undefined);
  assert.equal(imageNavigation(view.slice(99), '26').label, 'Image 1 of 26 in view');
});

test('panning away excludes the open image and starts at the first visible result', () => {
  const first = { id: 'a' };
  assert.deepEqual(imageNavigation([first], 'other'), {
    label: '1 image in view', previous: undefined, next: first,
  });
  assert.equal(imageNavigation([], 'other').next, undefined);
  assert.equal(imageNavigation([first], 'a').next, undefined);
});

test('all-caps titles keep short labels, mixed case, acronyms and identifiers', () => {
  for (const [title, expected] of [
    ['USB', 'USB'], ['EBSE', 'EBSE'], ['NDC S4', 'NDC S4'],
    ['FAZENDA_POMBO_2026_12_01', 'Fazenda Pombo'],
    ['BATU KARAMPUANG', 'Batu Karampuang'], ['NEW YORK UAV R2C5', 'New York UAV R2C5'],
    ['ÉCOLE DE PARIS', 'École de Paris'], ['RIO DE JANEIRO', 'Rio de Janeiro'],
    ['NDVI SURVEY', 'NDVI Survey'], ['Aerial UAV SURVEY', 'Aerial UAV SURVEY'],
    ['10300100A2A41000', '10300100A2A41000'],
  ]) {
    const f = fromTileProps({ title });
    assert.equal(displayTitle(f), expected);
    assert.equal(f.title, title);
  }
});
