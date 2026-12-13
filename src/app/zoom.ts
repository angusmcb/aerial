// Use the visible portion of the projected bounds so a sliver at the edge
// gets the same help as a distant image.
export function needsZoomHint(corners: { x: number; y: number }[], width: number, height: number): boolean {
  const xs = corners.map(p => p.x);
  const ys = corners.map(p => p.y);
  const visibleWidth = Math.min(width, Math.max(...xs)) - Math.max(0, Math.min(...xs));
  const visibleHeight = Math.min(height, Math.max(...ys)) - Math.max(0, Math.min(...ys));
  return Math.max(0, visibleWidth) * Math.max(0, visibleHeight) < width * height * 0.05;
}
