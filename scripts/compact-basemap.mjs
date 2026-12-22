import { featureFilter } from '@maplibre/maplibre-gl-style-spec';
import { VectorTileLayer } from '@mapbox/vector-tile';
import { PbfReader, PbfWriter } from 'pbf';

function* fields(bytes) {
  const reader = new PbfReader(bytes);
  while (reader.pos < reader.length) {
    const start = reader.pos;
    const tag = reader.readVarint();
    const value = reader.pos;
    reader.skip(tag);
    if (reader.pos > reader.length) throw new Error('truncated vector tile');
    yield { number: tag >>> 3, raw: bytes.subarray(start, reader.pos), value: bytes.subarray(value, reader.pos) };
  }
}

function copy(writer, bytes) {
  writer.realloc(bytes.length);
  writer.buf.set(bytes, writer.pos);
  writer.pos += bytes.length;
}

/**
 * For a tile of zoom z, a test per source layer: can any style layer draw this
 * feature? MapLibre builds a tile's buckets once, at the tile's own integer
 * zoom (also when it later shows the tile overzoomed or on the globe): a style
 * layer is skipped when z < minzoom or z >= maxzoom, and its filter is
 * evaluated with zoom = z. A feature no layer accepts there is never drawn or
 * queryable from this tile, so it can go. (Positron's z0-3 tiles are mostly
 * state and province labels, which it draws from z5 and z8.) Filters that
 * need geometry or the camera keep every feature they might take.
 */
function drawnAt(styleText, z) {
  const style = JSON.parse(styleText);
  if (!style || typeof style !== 'object' || !Array.isArray(style.layers)) return null;
  const tests = new Map();
  style.layers.forEach((layer, i) => {
    const sourceLayer = layer['source-layer'];
    if (typeof sourceLayer !== 'string') return;
    if (!tests.has(sourceLayer)) tests.set(sourceLayer, []);
    if ((layer.minzoom ?? 0) > z || (layer.maxzoom ?? 24) <= z) return;
    const compiled = featureFilter(layer.filter, `layers[${i}].filter`);
    tests.get(sourceLayer).push(compiled.needGeometry || compiled.needCamera ? () => true : (feature) => compiled.filter({ zoom: z }, feature));
  });
  return (sourceLayer, feature) => {
    const list = tests.get(sourceLayer);
    if (!list) return false; // no style layer reads it
    const f = { type: feature.type, properties: feature.properties, id: feature.id };
    return list.some((test) => test(f));
  };
}

// Keep the geometry, IDs and non-name attributes verbatim. Rebuild the
// per-layer key/value dictionaries so unused translations leave no bytes.
// keep(i) says whether the layer's i-th feature stays.
function compactLayer(bytes, styleText, keep = () => true) {
  const parts = [...fields(bytes)];
  const keys = parts.filter((f) => f.number === 3).map((f) => new PbfReader(f.value).readString());
  const values = parts.filter((f) => f.number === 4);
  const keyIndices = new Map();
  const valueIndices = new Map();
  const layer = new PbfWriter();
  let index = -1;
  let featureCount = 0;

  for (const part of parts) {
    if (part.number === 3 || part.number === 4) continue;
    if (part.number !== 2) {
      copy(layer, part.raw);
      continue;
    }
    if (!keep(++index)) continue;
    featureCount++;

    const feature = new PbfWriter();
    for (const field of fields(new PbfReader(part.value).readBytes())) {
      if (field.number !== 2) {
        copy(feature, field.raw);
        continue;
      }

      const tags = new PbfReader(new PbfReader(field.value).readBytes());
      const kept = [];
      while (tags.pos < tags.length) {
        const keyIndex = tags.readVarint();
        const valueIndex = tags.readVarint();
        const key = keys[keyIndex];
        if (key === undefined || !values[valueIndex]) throw new Error('bad vector tile tag');
        if (/^name[:_]/.test(key) && !styleText.includes(key)) continue;
        if (!keyIndices.has(keyIndex)) {
          keyIndices.set(keyIndex, keyIndices.size);
          layer.writeStringField(3, key);
        }
        if (!valueIndices.has(valueIndex)) {
          valueIndices.set(valueIndex, valueIndices.size);
          copy(layer, values[valueIndex].raw);
        }
        kept.push(keyIndices.get(keyIndex), valueIndices.get(valueIndex));
      }
      feature.writePackedVarint(2, kept);
    }
    layer.writeBytesField(2, feature.finish());
  }
  return index >= 0 && featureCount === 0 ? null : layer.finish();
}

/**
 * The tile with unused translations removed and, given its zoom z, the
 * features no style layer draws at that zoom (see drawnAt). A layer left
 * with no features is dropped.
 */
export function compactBasemapTile(bytes, styleText, z) {
  const drawn = z === undefined ? null : drawnAt(styleText, z);
  const tile = new PbfWriter();
  for (const field of fields(bytes)) {
    if (field.number === 3) {
      const layerBytes = new PbfReader(field.value).readBytes();
      let keep;
      if (drawn) {
        const layer = new VectorTileLayer(new PbfReader(layerBytes), layerBytes.length);
        keep = (i) => drawn(layer.name, layer.feature(i));
      }
      const compact = compactLayer(layerBytes, styleText, keep);
      if (compact) tile.writeBytesField(3, compact);
    } else {
      copy(tile, field.raw);
    }
  }
  return tile.finish();
}
