/** The full sorted sidebar list, including cards that haven't rendered yet.
 * After panning away, the open image has no position in the new view. */
export function imageNavigation<T extends { id: string }>(visible: T[], selectedId: string) {
  const count = visible.length;
  const index = visible.findIndex(f => f.id === selectedId);
  const label = index < 0
    ? `${count} ${count === 1 ? 'image' : 'images'} in view`
    : `Image ${index + 1} of ${count} in view`;
  return {
    label,
    previous: index > 0 ? visible[index - 1] : undefined,
    next: visible[index + 1] as T | undefined,
  };
}
