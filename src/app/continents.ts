import { fold } from './oam';

// Chrome can return literal numeric region codes for UN M49 names.
// Supply our own translations for the supported UI languages.
const names: Record<string, string[]> = {
  en: ['Africa', 'Europe', 'Asia', 'North America', 'South America', 'Oceania', 'Antarctica'],
  fr: ['Afrique', 'Europe', 'Asie', 'Amérique du Nord', 'Amérique du Sud', 'Océanie', 'Antarctique'],
  de: ['Afrika', 'Europa', 'Asien', 'Nordamerika', 'Südamerika', 'Ozeanien', 'Antarktis'],
  es: ['África', 'Europa', 'Asia', 'América del Norte', 'América del Sur', 'Oceanía', 'Antártida'],
  pt: ['África', 'Europa', 'Ásia', 'América do Norte', 'América do Sul', 'Oceania', 'Antártida'],
  it: ['Africa', 'Europa', 'Asia', 'America del Nord', 'America del Sud', 'Oceania', 'Antartide'],
};

// Size the globe relative to the shorter side of the map pane.
const regions: Array<[[number, number], number, string[]]> = [
  [[18, 2], 1.32, []],
  [[15, 53], 1.85, []],
  [[92, 37], 1.04, []],
  [[-101, 46], 1.22, ['Norteamérica', 'Nord America']],
  [[-60, -18], 1.36, ['Sudamérica', 'Sud America']],
  [[163, -19], 1.16, ['Australasia']],
  [[0, -82], 1.65, []],
];

export function continentIndex(locale: string) {
  const local = names[locale.split('-')[0]] ?? names.en;
  return regions.map(([center, span, extra], i) => ({
    name: local[i], center, span,
    aliases: new Set([...extra, ...Object.values(names).map(row => row[i])].map(fold)),
  }));
}
