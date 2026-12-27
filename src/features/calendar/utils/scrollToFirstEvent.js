// A calendar grid scrolls in its own box, so it opens on its first event and not on empty hours.
// The hour is the earliest of all the days in view, so no lesson hides above it; sideways, a view that
// includes today opens on today's lessons. `keepColumns` leaves the sideways position.
export function scrollToFirstEvent(grid, { keepColumns = false } = {}) {
  if (!grid) return;
  const today = grid.querySelectorAll('.fc-timegrid-col.fc-day-today .fc-timegrid-event');
  const events = [...grid.querySelectorAll('.fc-timegrid-event')];
  if (!events.length) return;
  const top = Math.min(...events.map((event) => event.getBoundingClientRect().top));
  // The first column in reading order: on the right.
  const right = Math.max(...[...(today.length ? today : events)].map((event) => event.getBoundingClientRect().right));
  const box = grid.getBoundingClientRect();
  const headerHeight = grid.querySelector('.fc-scrollgrid-section-header')?.offsetHeight || 0;
  grid.scrollTop += top - box.top - headerHeight - 12;
  if (keepColumns) return;
  const axisWidth = grid.querySelector('.fc-timegrid-axis')?.offsetWidth || 0;
  grid.scrollLeft += right - (box.right - axisWidth) + 4;
}
