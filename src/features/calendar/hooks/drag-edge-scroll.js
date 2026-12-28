const EDGE = 56;
const MAX_STEP = 18;

/**
 * How far to scroll a box in one frame while something is dragged at `point`: `{ x, y }` pixels, 0 away
 * from the edges and more the closer the point is to one. Outside the box counts as the edge itself.
 * `insets` are the parts of the box covered by held headers.
 */
export function edgeScrollStep(point, box, insets = {}) {
  const along = (position, start, end) => {
    const size = Math.min(EDGE, (end - start) / 4);
    if (size <= 0) return 0;
    const toStart = Math.max(0, position - start);
    const toEnd = Math.max(0, end - position);
    if (toStart < size && toStart <= toEnd) return -Math.ceil(MAX_STEP * (1 - toStart / size));
    if (toEnd < size) return Math.ceil(MAX_STEP * (1 - toEnd / size));
    return 0;
  };
  return {
    x: along(point.x, box.left, box.right - (insets.right || 0)),
    y: along(point.y, box.top + (insets.top || 0), box.bottom),
  };
}

/**
 * The part of `step` the drag asked for. A lesson picked up near an edge must not run away: an axis
 * scrolls only after the pointer was away from its edges, or moved `toward` pixels in that direction.
 * `drag` is `{ from, point, freed }`; `freed` remembers the axes that were away from the edges.
 */
export function wantedStep(step, drag, toward = 24) {
  const wanted = {};
  for (const axis of ['x', 'y']) {
    if (!step[axis]) drag.freed[axis] = true;
    const moved = (drag.point[axis] - drag.from[axis]) * Math.sign(step[axis]);
    wanted[axis] = drag.freed[axis] || moved >= toward ? step[axis] : 0;
  }
  return wanted;
}
