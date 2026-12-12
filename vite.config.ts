import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  // Relative asset URLs: the site is served from a sub-path
  // (angusmcb.com/aerial/ on GitHub Pages) and must work wherever it's put.
  base: './',
  // MapLibre (ESM build) and geotiff both start web workers from URLs relative
  // to their own modules; Vite's dependency pre-bundling breaks those URLs.
  optimizeDeps: { exclude: ['maplibre-gl', 'geotiff'] },
  build: {
    rollupOptions: {
      input: { main: resolve(import.meta.dirname, 'index.html'), compare: resolve(import.meta.dirname, 'compare.html') },
    },
  },
});
