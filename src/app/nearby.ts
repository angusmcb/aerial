// Cover large gaps quickly at street scale, then widen more gradually.
// At z0 the whole facing hemisphere is already visible.
export function nextZoom(current: number, min: number): number | null {
  const floor = Math.max(min, 0);
  if (current <= floor + 0.001) return null;
  return Math.max(floor, current - (current > 10 ? 2 : 1));
}
