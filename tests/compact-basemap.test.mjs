import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader, PbfWriter } from 'pbf';
import { compactBasemapTile } from '../scripts/compact-basemap.mjs';

test('compact basemap tiles preserve feature geometry, IDs and displayed names', () => {
  const tile = new PbfWriter();
  tile.writeMessage(3, (_, layer) => {
    layer.writeStringField(1, 'place');
    for (const key of ['name:fr', 'rank', 'name_en', 'name:nonlatin']) layer.writeStringField(3, key);
    for (const name of ['Moscou', 'Moscow', 'Москва']) {
      layer.writeMessage(4, (value, writer) => writer.writeStringField(1, value), name);
    }
    layer.writeMessage(4, (_, writer) => writer.writeVarintField(5, 3), null);
    for (const id of [41, 42]) {
      layer.writeMessage(2, (featureId, feature) => {
        feature.writeVarintField(1, featureId);
        feature.writePackedVarint(2, [0, 0, 1, 3, 2, 1, 3, 2]);
        feature.writeVarintField(3, 1);
        feature.writePackedVarint(4, [9, 20, 40]);
      }, id);
    }
    layer.writeVarintField(5, 4096);
    layer.writeVarintField(15, 2);
  }, null);

  const original = tile.finish();
  const compact = compactBasemapTile(original, JSON.stringify(['get', 'name_en', 'name:nonlatin']));
  const before = new VectorTile(new PbfReader(original)).layers.place;
  const after = new VectorTile(new PbfReader(compact)).layers.place;
  assert.ok(compact.length < original.length);
  assert.equal(after.extent, before.extent);
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i++) {
    const feature = after.feature(i);
    assert.equal(feature.id, before.feature(i).id);
    assert.deepEqual(feature.loadGeometry(), before.feature(i).loadGeometry());
    assert.deepEqual({ ...feature.properties }, { rank: 3, name_en: 'Moscow', 'name:nonlatin': 'Москва' });
  }
});

test('compact basemap tiles drop features no style layer draws at the tile zoom', () => {
  const tile = new PbfWriter();
  const layerOf = (name, classes) => tile.writeMessage(3, (_, layer) => {
    layer.writeStringField(1, name);
    layer.writeStringField(3, 'class');
    for (const c of classes) layer.writeMessage(4, (value, writer) => writer.writeStringField(1, value), c);
    classes.forEach((_, i) => layer.writeMessage(2, (_, feature) => {
      feature.writeVarintField(1, i + 1);
      feature.writePackedVarint(2, [0, i]);
      feature.writeVarintField(3, 1);
      feature.writePackedVarint(4, [9, 20, 40]);
    }, null));
    layer.writeVarintField(5, 4096);
    layer.writeVarintField(15, 2);
  }, null);
  layerOf('place', ['country', 'state', 'city', 'province']);
  layerOf('poi', ['shop']);
  const style = JSON.stringify({
    layers: [
      { id: 'country', 'source-layer': 'place', maxzoom: 9, filter: ['==', ['get', 'class'], 'country'] },
      { id: 'state', 'source-layer': 'place', minzoom: 5, filter: ['==', 'class', 'state'] }, // legacy filter
      { id: 'city', 'source-layer': 'place', minzoom: 3, filter: ['==', ['get', 'class'], 'city'] },
      { id: 'gone', 'source-layer': 'place', maxzoom: 3, filter: ['==', ['get', 'class'], 'province'] },
    ],
  });
  const bytes = tile.finish();
  const classesAt = (z) => {
    const layers = new VectorTile(new PbfReader(compactBasemapTile(bytes, style, z))).layers;
    assert.equal(layers.poi, undefined, 'a layer no style layer reads is dropped');
    const place = layers.place;
    return Array.from({ length: place.length }, (_, i) => [place.feature(i).id, place.feature(i).properties.class]);
  };
  assert.deepEqual(classesAt(2), [[1, 'country'], [4, 'province']]);
  assert.deepEqual(classesAt(3), [[1, 'country'], [3, 'city']]); // maxzoom is exclusive, minzoom inclusive
  assert.deepEqual(classesAt(5), [[1, 'country'], [2, 'state'], [3, 'city']]);
});
