import { readFileSync } from 'node:fs';
import { PbfWriter } from 'pbf';

// Convert the generated masks' grid deltas to signed varints for the worker.
export function countryData() {
  const id = 'virtual:country-data';
  return {
    name: 'country-data',
    resolveId: source => source === id ? id : null,
    load(source) {
      if (source !== id) return;
      const { arcs, ...metadata } = JSON.parse(readFileSync(new URL('./country-masks.json', import.meta.url), 'utf8'));
      const writer = new PbfWriter();
      for (const arc of arcs) {
        writer.writeVarint(arc.length);
        for (const [dx, dy] of arc) {
          writer.writeSVarint(dx);
          writer.writeSVarint(dy);
        }
      }
      const data = { ...metadata, arcs: Buffer.from(writer.finish()).toString('base64') };
      return 'export default ' + JSON.stringify(data);
    },
  };
}
