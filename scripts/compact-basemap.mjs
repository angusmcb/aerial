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

// Keep the geometry, IDs and non-name attributes verbatim. Rebuild the
// per-layer key/value dictionaries so unused translations leave no bytes.
function compactLayer(bytes, styleText) {
  const parts = [...fields(bytes)];
  const keys = parts.filter((f) => f.number === 3).map((f) => new PbfReader(f.value).readString());
  const values = parts.filter((f) => f.number === 4);
  const keyIndices = new Map();
  const valueIndices = new Map();
  const layer = new PbfWriter();

  for (const part of parts) {
    if (part.number === 3 || part.number === 4) continue;
    if (part.number !== 2) {
      copy(layer, part.raw);
      continue;
    }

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
  return layer.finish();
}

export function compactBasemapTile(bytes, styleText) {
  const tile = new PbfWriter();
  for (const field of fields(bytes)) {
    if (field.number === 3) {
      tile.writeBytesField(3, compactLayer(new PbfReader(field.value).readBytes(), styleText));
    } else {
      copy(tile, field.raw);
    }
  }
  return tile.finish();
}
