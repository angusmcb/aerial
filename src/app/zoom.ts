// Use the visible portion of the projected bounds so a sliver at the edge
// gets the same help as a distant image.
export function needsZoomHint(corners: { x: number; y: number }[], width: number, height: number): boolean {
  const xs = corners.map(p => p.x);
  const ys = corners.map(p => p.y);
  const visibleWidth = Math.min(width, Math.max(...xs)) - Math.max(0, Math.min(...xs));
  const visibleHeight = Math.min(height, Math.max(...ys)) - Math.max(0, Math.min(...ys));
  if (visibleWidth <= 0 || visibleHeight <= 0) return true;
  const area = visibleWidth * visibleHeight;
  if (area >= width * height * 0.05) return false;

  // Narrow satellite strips can fill the frame along one axis alone.
  // Keep the hint for a clipped edge of a larger image.
  const fullArea = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
  const spansView = visibleWidth >= width * 0.5 || visibleHeight >= height * 0.5;
  return !spansView || area < fullArea * 0.8;
}

/** Fit the globe to a share of the shorter side of the map pane: three
 * quarters by default, nearly all of it on desktop (see globeZoom in main.ts;
 * the drawn globe comes out about 5% smaller than this estimate).
 * The globe's diameter is about 144 × 2^zoom CSS pixels. */
export function globeZoomForSize(size: number, share = 0.75): number {
  return Math.max(0.5, Math.min(3, Math.log2((share * size) / 144)));
}
