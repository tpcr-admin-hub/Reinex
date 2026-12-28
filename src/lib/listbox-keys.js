/**
 * The option an arrow key moves to in an input with a list (combo and time pickers).
 * -1 means no option is marked. `startIndex` is where the first arrow press lands.
 */
export function nextOptionIndex({ key, index, count, startIndex = -1 }) {
  if (count <= 0) return -1;
  if (index < 0 && startIndex >= 0 && startIndex < count) return startIndex;
  if (key === 'ArrowDown') return index < 0 || index >= count - 1 ? 0 : index + 1;
  if (key === 'ArrowUp') return index <= 0 ? count - 1 : index - 1;
  return index;
}
