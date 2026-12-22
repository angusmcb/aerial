import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
after(() => server.close());
const { fetchNewest } = await server.ssrLoadModule('/src/app/oam.ts');
const { buildingsFor } = await server.ssrLoadModule('/src/app/buildings.ts');

const member = (id, buildings) => [id, 0.5, '2026-12-01', 'satellite', null, null, ...(buildings === undefined ? [] : [buildings])];
const item = (id, collection, notable) => ({
  id, collection, bbox: [0, 0, 1, 1], properties: { datetime: '2026-12-01T00:00:00Z', notable },
  assets: { visual: { href: `https://x/${id}.tif` } },
});

test('the notable feed\'s building counts answer without a request; unknown ones still ask', async () => {
  const feed = { features: [
    item('a', 'planet-opendata', { buildings: 120, group: { key: 'g', size: 4, members: [member('a', 120), member('b', 0), member('c', null), member('d')] } }),
    item('e', 'openaerialmap', { group: { key: 'e', size: 1 } }),
  ] };
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).includes('/feeds/oam-notable.json')) return new Response(JSON.stringify(feed));
    return new Response(JSON.stringify({ tiles: ['https://t/{z}/{x}/{y}.mvt'], 'buildings:count': 5 }));
  };
  try {
    await fetchNewest();
    asked.length = 0;
    const f = (collection, id) => ({ collection, id });
    const a = await buildingsFor(f('planet-opendata', 'a'));
    assert.equal(a.count, 120);
    assert.match(a.tilejson, /\/buildings\/planet-opendata\/a\.json$/);
    assert.equal(await buildingsFor(f('planet-opendata', 'b')), null); // processed, none
    assert.equal(await buildingsFor(f('planet-opendata', 'c')), null); // not processed yet
    assert.deepEqual(asked, []);
    assert.equal((await buildingsFor(f('planet-opendata', 'd'))).count, 5); // not known: asked
    assert.equal((await buildingsFor(f('openaerialmap', 'e'))).count, 5);
    assert.equal(asked.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});
