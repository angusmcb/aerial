declare module 'virtual:basemap-style' {
  // The style itself, or its URL if OpenFreeMap couldn't be reached at build time.
  const style: import('maplibre-gl').StyleSpecification | string;
  export const compactTiles: Record<string, string>;
  export default style;
}

declare module 'virtual:country-data' {
  const data: {
    scale: [number, number];
    translate: [number, number];
    countries: [string, number[][]][];
    arcs: string;
  };
  export default data;
}
