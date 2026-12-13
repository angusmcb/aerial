// Display only. The original catalogue title remains available for search
// and attribution. Match full dates before trying standalone years.
const year = '(?:19[89]\\d|20[0-3]\\d)';
const day = '(?:3[01]|[12]\\d|0?[1-9])';
const month = '(?:1[0-2]|0?[1-9])';
const sep = '[ ./_-]';
const md = `(?:${day}${sep}${month}|${month}${sep}${day})`;
const numeric = new RegExp(
  `(?<!\\d)(?:${year}${sep}${month}${sep}${day}|${md}${sep}${year}|${year}年(?:${month}月(?:${day}日?)?)?)(?!\\d)`, 'gu',
);
const short = new RegExp(`(?<![\\p{L}\\d])(?:${md}[-/.]\\d{2}|\\d{2}[-/.]${month}[-/.]${day})(?![\\p{L}\\d])`, 'gu');
const compact = new RegExp(
  `(?<!\\d)(?:${year}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])|(?:0[1-9]|[12]\\d|3[01])(?:0[1-9]|1[0-2])${year}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])${year})(?!\\d)`, 'g',
);
const timestamp = new RegExp(`(?<!\\d)${year}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])(?:[01]\\d|2[0-3])[0-5]\\d[0-5]\\d(?!\\d)`, 'g');
const monthYear = new RegExp(`(?<!\\d)(?:${year}(?:0[1-9]|1[0-2])|(?:0[1-9]|1[0-2])${year})(?!\\d)`, 'g');
const standalone = new RegExp(`(?<![\\p{L}\\d])${year}(?![\\p{L}\\d])`, 'gu');

// Include abbreviated and full month names in the search UI languages.
const months = new Set(['sept', 'setiembre', 'aout', 'fevrier', 'marz']);
for (const language of ['en', 'fr', 'es', 'de', 'it', 'pt']) {
  for (const month of ['short', 'long'] as const) {
    const formatter = new Intl.DateTimeFormat(language, { month });
    for (let i = 0; i < 12; i++) months.add(formatter.format(new Date(2000, i, 1)).replace(/\.$/, ''));
  }
}
const name = `(?:${[...months].join('|')})\\.?`;
const gap = '[ ,./_-]*(?:de +)?';
const named = new RegExp(
  `(?<![\\p{L}\\d])(?:${day}(?:st|nd|rd|th|er)?${gap}${name}${gap}(?:${year}|\\d{2})|` +
  `${name}(?: *[-–/] *${name})?${gap}(?:${day}(?:st|nd|rd|th)?${gap})?${year}|` +
  `${year}${gap}${name}(?:${gap}${day})?)(?![\\p{L}\\d])`, 'giu',
);

// Month/day without a year. Deliberately keep "31 de Marzo" and
// similar street and settlement names, which occur in the catalogue.
const ordinal = `${day}(?:st|nd|rd|th|er)?`;
const partial = new RegExp(
  `(?<![\\p{L}\\d])(?:${ordinal}[ -]?${name}|${name}[ -]?${ordinal}(?:[-–]${ordinal})?)(?![\\p{L}\\d])`, 'giu',
);

export function withoutDates(title: string): string {
  const marker = '\u0001';
  const marked = title.replace(named, marker).replace(numeric, marker).replace(timestamp, marker)
    .replace(compact, (date, at: number, input: string) => {
      // A Maxar scene ID can include what looks like an eight-digit date.
      const left = input.slice(0, at).match(/[a-f0-9]+$/i)?.[0] ?? '';
      const right = input.slice(at + 8).match(/^[a-f0-9]+/i)?.[0] ?? '';
      return left.length + right.length >= 8 ? date : marker;
    })
    .replace(short, marker).replace(monthYear, marker).replace(partial, marker)
    .replace(/(\p{L}{3,})(?:19[89]\d|20[0-3]\d)(?!\d)/gu, '$1' + marker)
    .replace(standalone, marker);
  if (!marked.includes(marker)) return title;
  return marked
    .replace(/\x01(?:T| +)\d\d?:\d\d(?::\d\d(?:\.\d+)?)?(?:Z| UTC)?/gi, marker)
    .replace(/\x01 +(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\b/g, marker)
    .replace(/[(\[]\s*\x01\s*[)\]]/g, marker)
    .replace(/(?:\s*[-–—,:;|/]\s*)?\x01/g, ' ')
    .replace(/^[\s,.:;|/–—-]+|[\s,.:;|/–—-]+$/g, '')
    .replace(/\s+([,;)])/g, '$1')
    .replace(/\s+/g, ' ').trim() || 'Survey';
}

// Maxar uploads to OpenAerialMap use several catalogue and export formats.
// Preserve the full source title for attribution, search and scene matching.
export function maxarTitle(raw: string, sensor: string): string | undefined {
  const tile = /^SG_Dakar_(\d\dQ\d)_V(\d+)_(R\d+C\d+)$/i.exec(raw);
  if (tile) return `Dakar · ${tile[3]} (20${tile[1]}, v${tile[2]})`;

  const quake = /^(.+)_post\d{4}Earthquake_MaxarODP_\d+cm$/i.exec(raw);
  if (quake) return `${quake[1]} (after earthquake)`;

  const title = raw.replace(/_+/g, ' ');
  const sceneId = /\b[\da-f]{15,16}\b/i;
  const scene = sceneId.exec(title);
  if (!scene && !/^maxar\b/i.test(title)) return;
  const subject = withoutDates(title
    .replace(sceneId, ' ')
    .replace(/\bMaxar\b(?: Open Data| Satellite)?(?: Imagery(?: of)?)?/gi, ' ')
    .replace(/\b(?:WorldView|GeoEye)-\d\b/gi, ' ')
    .replace(/^[\s–—-]+|[\s–—-]+$/g, '').replace(/\s+/g, ' '));
  if (subject && subject !== 'Survey') {
    return subject
      .replace(/^([^(]+) \(TS (.+) (pre|post)-event\)$/i, '$1 · Tropical Storm $2 ($3-event)')
      .replace(/ (pre|post)-event$/i, ' ($1-event)')
      .replace(/^(Helene|Milton)$/i, 'Hurricane $1')
      .replace(/^Post Event Imagery of (.+)$/i, '$1 (post-event)')
      .replace(/^MYA MOCHA$/i, 'Cyclone Mocha · Myanmar');
  }
  if (!scene) return;
  // Never infer a place from a scene ID. Keep a suffix to distinguish scenes.
  const satellite = sensor.trim()
    .replace(/^(?:worldview-?|wv)0?(\d)$/i, 'WorldView-$1')
    .replace(/^(?:geoeye-?|geo?)0?1$/i, 'GeoEye-1');
  return `${satellite || 'Satellite'} scene · …${scene[0].slice(-8)}`;
}

// Most all-caps titles are place names. Leave short labels, scene IDs and
// mixed-case spelling alone. Count letters outside alphanumeric tile codes.
const acronyms = new Set(['UAV', 'UAS', 'GIS', 'GPS', 'RGB', 'NDVI', 'DEM', 'DSM', 'DTM', 'UTM', 'LIDAR', 'NASA', 'NOAA', 'USA', 'DRC', 'UK', 'EU', 'UN', 'EPAMIG', 'UFV', 'CRP', 'RU', 'BBT', 'MU', 'NW', 'NE', 'SW', 'SE']);
export function titleCaseForDisplay(title: string): string {
  if (/\p{Lu}/u.test(title) && !/\p{Ll}/u.test(title)) {
    const words = title.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
    const letters = words.filter(w => !/\p{N}/u.test(w)).join('');
    if ([...letters].length > 5) {
      return title.replace(/[\p{L}\p{M}\p{N}]+/gu, (word, offset) => {
        if (/\p{N}/u.test(word) || acronyms.has(word)) return word;
        if (offset > 0 && /^(OF|THE|AND|DE|DA|DO|DEL|DES|DU|DI|DOS|DAS|Y|ET)$/.test(word)) return word.toLowerCase();
        return word.toLowerCase().replace(/\p{L}/u, letter => letter.toUpperCase());
      });
    }
  }
  return title.replace(/\p{L}/u, letter => letter.toUpperCase());
}
