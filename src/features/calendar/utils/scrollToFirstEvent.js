// A calendar grid scrolls in its own box, so it opens on its first event and not on empty hours.
// When the view includes today, "first" is counted within today. `keepColumns` leaves the sideways position.
export function scrollToFirstEvent(grid, { keepColumns = false } = {}) {
  if (!grid) return;
  const today = grid.querySelectorAll('.fc-timegrid-col.fc-day-today .fc-timegrid-event');
  const events = [...(today.length ? today : grid.querySelectorAll('.fc-timegrid-event'))];
  if (!events.length) return;
  const rects = events.map((event) => event.getBoundingClientRect());
  const top = Math.min(...rects.map((rect) => rect.top));
  // The first column in reading order: on the right.
  const right = Math.max(...rects.map((rect) => rect.right));
  const box = grid.getBoundingClientRect();
  const headerHeight = grid.querySelector('.fc-scrollgrid-section-header')?.offsetHeight || 0;
  grid.scrollTop += top - box.top - headerHeight - 12;
  if (keepColumns) return;
  const axisWidth = grid.querySelector('.fc-timegrid-axis')?.offsetWidth || 0;
  grid.scrollLeft += right - (box.right - axisWidth) + 4;
}
