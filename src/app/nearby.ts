import type { Entry } from './catalogue';
import { matchesFilters, type Filters } from './oam';

const rad = Math.PI / 180;
const mercatorY = (lat: number) => Math.asinh(Math.tan(Math.max(-85, Math.min(85, lat)) * rad)) / (2 * Math.PI);

// Estimate a centred viewport containing two additional surveys, with
// some margin for the low-resolution index and globe projection.
export function nearbyZoom(entries: Entry[], filters: Filters, skip: Set<string>,
  center: { lng: number; lat: number }, width: number, height: number, current: number) {
  const y = mercatorY(center.lat);
  let nearest = Infinity;
  let second = Infinity;
  for (const { props, bbox: [w, s, e, n] } of entries) {
    if (skip.has(String(props._id)) || !matchesFilters(props, filters)) continue;
    const dx = Math.abs(((w + e) / 2 - center.lng) / 360);
    const dy = Math.abs(mercatorY((s + n) / 2) - y);
    const distance = Math.max(Math.abs(dx - Math.round(dx)) / width, dy / height);
    if (distance < nearest) {
      second = nearest;
      nearest = distance;
    } else if (distance < second) second = distance;
  }
  const extent = Number.isFinite(second) ? second : nearest;
  if (!Number.isFinite(extent)) return null;
  return Math.max(0, Math.min(current - 0.8, Math.log2(0.39 / (512 * extent))));
}
