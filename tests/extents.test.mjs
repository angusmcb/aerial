import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
after(() => server.close());
const { isPlaceholder, placesImage, tileStep, withPiece } = await server.ssrLoadModule('/src/app/extents.ts');

const square = (x, y, size) => [x, y, x + size, y + size];
const unit = square(39, -7, tileStep(2)); // a small image as z2 draws it
const real = square(39.02, -6.99, 0.0005); // about 50 m

test('a one-unit square is a placeholder at its own zoom only', () => {
  assert.equal(isPlaceholder(unit, 2), true);
  assert.equal(isPlaceholder(unit, 5), false);
  assert.equal(isPlaceholder(square(39, -7, 2 * tileStep(2)), 2), false);
});

test('a small image seen zoomed out keeps its real size once zoomed in, in either order', () => {
  const point = withPiece(undefined, unit, 2);
  assert.equal(point.point, true);
  assert.equal(point.bbox[0], point.bbox[2]);
  assert.deepEqual(withPiece(point, real, 13), { bbox: real, point: false });
  assert.deepEqual(withPiece(withPiece(undefined, real, 13), unit, 2), { bbox: real, point: false });
});

test('real pieces from several tiles still add up', () => {
  const a = withPiece(undefined, [39, -7, 39.1, -6.9], 9);
  assert.deepEqual(withPiece(a, [39.1, -7, 39.2, -6.9], 9).bbox, [39, -7, 39.2, -6.9]);
});

test('only close-in tiles say which images belong together', () => {
  assert.equal(placesImage(unit, 2), false);
  assert.equal(placesImage(square(39, -7, 0.5), 2), false);
  assert.equal(placesImage(square(39, -7, tileStep(7)), 7), false);
  assert.equal(placesImage(square(39, -7, 0.01), 7), true);
});
