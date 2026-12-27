import test from 'node:test';
import assert from 'node:assert/strict';
import { scrollToFirstEvent } from '../src/features/calendar/utils/scrollToFirstEvent.js';

const event = (top, right) => ({ getBoundingClientRect: () => ({ top, right }) });

/** A grid with lessons of today and of the other days, in the shape the function reads. */
function grid({ today = [], other = [] }) {
  return {
    scrollTop: 0,
    scrollLeft: 0,
    querySelectorAll: (selector) => (selector.includes('fc-day-today') ? today : [...today, ...other]),
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 100, right: 1000 }),
  };
}

test('a week opens on its earliest lesson, also when the lessons of today are later', () => {
  const week = grid({ today: [event(800, 900)], other: [event(500, 400)] });
  scrollToFirstEvent(week);
  assert.equal(week.scrollTop, 500 - 100 - 12);
});

test('sideways, a week that includes today opens on the lessons of today', () => {
  const week = grid({ today: [event(800, 700)], other: [event(500, 950)] });
  scrollToFirstEvent(week);
  assert.equal(week.scrollLeft, 700 - 1000 + 4);
});

test('a view with no lessons does not move', () => {
  const empty = grid({});
  scrollToFirstEvent(empty);
  assert.equal(empty.scrollTop, 0);
});
