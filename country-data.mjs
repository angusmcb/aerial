import { createRequire } from 'node:module';
import { PbfWriter } from 'pbf';

// Preserve Natural Earth's quantized TopoJSON grid and shared borders. Only
// convert the JSON deltas to signed varints, packed into the deferred worker.
export function countryData() {
  const id = 'virtual:country-data';
  return {
    name: 'country-data',
    resolveId: source => source === id ? id : null,
    load(source) {
      if (source !== id) return;
      const atlas = createRequire(import.meta.url)('world-atlas/countries-50m.json');
      const writer = new PbfWriter();
      for (const arc of atlas.arcs) {
        writer.writeVarint(arc.length);
        for (const [dx, dy] of arc) {
          writer.writeSVarint(dx);
          writer.writeSVarint(dy);
        }
      }
      // A collapsed exterior cannot enclose a hole. In this atlas the
      // polar cap has a flat outer ring and a non-flat inner ring.
      const flat = atlas.arcs.map(arc => arc.slice(1).every(([, dy]) => dy === 0));
      const arcId = i => i < 0 ? ~i : i;
      // Even-odd containment uses all ring edges, regardless of direction.
      const countries = atlas.objects.countries.geometries.map(g => {
        const polygons = g.type === 'Polygon' ? [g.arcs] : g.arcs;
        const parts = polygons.filter(([outer]) => !outer.every(i => flat[arcId(i)]));
        return [g.properties.name, parts.map(p => p.flat().map(arcId))];
      });
      const data = { ...atlas.transform, countries, arcs: Buffer.from(writer.finish()).toString('base64') };
      return 'export default ' + JSON.stringify(data);
    },
  };
}
