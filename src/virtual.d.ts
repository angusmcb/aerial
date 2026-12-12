declare module 'virtual:basemap-style' {
  // The style itself, or its URL if OpenFreeMap couldn't be reached at build time.
  const style: import('maplibre-gl').StyleSpecification | string;
  export default style;
}
