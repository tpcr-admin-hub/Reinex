import { useCallback, useEffect, useRef } from 'react';

import { edgeScrollStep, wantedStep } from './drag-edge-scroll.js';

const DRAG_SOURCES = '.fc-event-draggable, .calendar-service-drag-item';
const MOVED_PX = 6;

/**
 * Scrolls the calendar's box while a lesson or a service is dragged near its edge, in both directions.
 * FullCalendar's own edge scrolling counts scrollLeft from 0 up, and in a right-to-left box it runs from
 * 0 down, so it cannot scroll sideways here.
 *
 * A mouse drag is recognised from the press. A touch drag starts after a long press, so the calendar
 * reports it: pass the returned function as FullCalendar's `eventDragStart`.
 */
export function useDragEdgeScroll(boxRef) {
  const dragRef = useRef(null);
  const beginRef = useRef(null);

  useEffect(() => {
    let frame = 0;
    const stop = () => {
      window.cancelAnimationFrame(frame);
      frame = 0;
      dragRef.current = null;
    };
    const tick = () => {
      const box = boxRef.current;
      const point = dragRef.current?.point;
      if (!box || !dragRef.current) { stop(); return; }
      if (dragRef.current.active && point) {
        const step = wantedStep(edgeScrollStep(point, box.getBoundingClientRect(), {
          right: box.querySelector('.fc-timegrid-axis')?.offsetWidth || 0,
          top: box.querySelector('.fc-scrollgrid-section-header')?.offsetHeight || 0,
        }), dragRef.current);
        if (step.x) box.scrollLeft += step.x;
        if (step.y) box.scrollTop += step.y;
      }
      frame = window.requestAnimationFrame(tick);
    };
    const begin = (state) => {
      stop();
      dragRef.current = { active: false, point: null, freed: {}, ...state };
      frame = window.requestAnimationFrame(tick);
    };
    const onMouseDown = (event) => {
      if (event.button !== 0 || !event.target.closest?.(DRAG_SOURCES)) return;
      begin({ from: { x: event.clientX, y: event.clientY } });
    };
    const onMove = (event) => {
      const drag = dragRef.current;
      if (!drag) return;
      const { clientX: x, clientY: y } = event.touches?.[0] ?? event;
      drag.point = { x, y };
      if (!drag.from) drag.from = drag.point;
      // A service comes from outside the box, so its drag scrolls only after it got inside.
      const box = boxRef.current?.getBoundingClientRect();
      const inside = box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      if (!drag.active && inside && Math.hypot(x - drag.from.x, y - drag.from.y) > MOVED_PX) drag.active = true;
    };
    beginRef.current = begin;

    const endEvents = ['mouseup', 'touchend', 'touchcancel', 'blur'];
    document.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('touchmove', onMove, { capture: true, passive: true });
    endEvents.forEach((name) => window.addEventListener(name, stop, true));
    return () => {
      stop();
      document.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('touchmove', onMove, true);
      endEvents.forEach((name) => window.removeEventListener(name, stop, true));
    };
  }, [boxRef]);

  return useCallback((info) => {
    if (info?.jsEvent?.type?.startsWith('touch')) beginRef.current?.({ from: null });
  }, []);
}
