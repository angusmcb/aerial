import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { fetchNewest } = await server.ssrLoadModule('/src/app/oam.ts');
const { buildingsArchive, buildingsFor } = await server.ssrLoadModule('/src/app/buildings.ts');

const member = (id, buildings) => [id, 0.5, '2026-12-01', 'satellite', null, null, ...(buildings === undefined ? [] : [buildings])];
const item = (id, collection, notable) => ({
  id, collection, bbox: [0, 0, 1, 1], properties: { datetime: '2026-12-01T00:00:00Z', notable },
  assets: { visual: { href: `https://x/${id}.tif` } },
});

test('the notable feed\'s building counts answer without a request; others read the item from R2', async () => {
  const feed = { features: [
    item('a', 'planet-opendata', { buildings: 120, group: { key: 'g', size: 4, members: [member('a', 120), member('b', 0), member('c', null), member('d')] } }),
    item('e', 'openaerialmap', { group: { key: 'e', size: 1 } }),
  ] };
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).includes('/feeds/oam-notable.json')) return new Response(JSON.stringify(feed));
    return new Response(JSON.stringify({ properties: { 'buildings:count': 5 }, assets: { pmtiles: { href: 'https://buildings.angusmcb.com/x/buildings.pmtiles' } } }));
  };
  try {
    await fetchNewest();
    asked.length = 0;
    const f = (collection, id) => ({ collection, id });
    const a = await buildingsFor(f('planet-opendata', 'a'));
    assert.deepEqual(a, { archive: null, count: 120 });
    assert.equal(await buildingsFor(f('planet-opendata', 'b')), null); // processed, none
    assert.equal(await buildingsFor(f('planet-opendata', 'c')), null); // not processed yet
    assert.deepEqual(asked, []);
    // Not known: the buildings catalogue's item, read straight from R2.
    assert.deepEqual(await buildingsFor(f('planet-opendata', 'd')), { archive: 'https://buildings.angusmcb.com/x/buildings.pmtiles', count: 5 });
    assert.deepEqual(asked, ['https://buildings.angusmcb.com/stac/collections/planet-opendata/items/d.json']);
    // For the map, the archive comes from the item even when the feed knew the count.
    assert.equal((await buildingsArchive(f('planet-opendata', 'a'))).archive, 'https://buildings.angusmcb.com/x/buildings.pmtiles');
    assert.equal(await buildingsArchive(f('planet-opendata', 'b')), null); // the feed said none: not asked
    assert.equal(asked.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('no buildings and a failed request are told apart', async () => {
  const realFetch = globalThis.fetch;
  const f = (id) => ({ id, collection: 'openaerialmap' });
  globalThis.fetch = async (url) => new Response('{}', { status: String(url).includes('missing') ? 404 : 503 });
  try {
    assert.equal(await buildingsFor(f('missing')), null);
    assert.equal(await buildingsFor(f('down')), undefined);
    assert.equal(await buildingsArchive(f('down')), undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});
