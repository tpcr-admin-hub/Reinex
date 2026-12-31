/**
 * The calendar grid runs on the farm's clock, whatever zone the computer is in. FullCalendar gets wall
 * times without an offset (`toGridTime`), and every Date it hands back is a "grid Date": its local
 * getters read the farm's wall clock. Such a Date is not an instant: save it with `instantOfGridDate`,
 * never with `toISOString()`. No React and no `@/` aliases, so `node:test` can import it.
 */
import { dateKeyFromCalendarDate, localDateKey, localDateTimeToUtc, localTime } from '../../../lib/local-time.js';

/** 'YYYY-MM-DDTHH:mm:00' on the farm's clock, for an instant; '' when it is not one. */
export function toGridTime(instant) {
  const dateKey = localDateKey(instant);
  return dateKey ? `${dateKey}T${localTime(instant)}:00` : '';
}

/** Now on the farm's clock: the red line and "today" of the grid. */
export function gridNow() {
  return toGridTime(new Date());
}

/** 'HH:mm' of a grid Date; '' when it is not a date. */
export function clockOfGridDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** The instant (ISO) that a grid Date stands for, or null. */
export function instantOfGridDate(date) {
  return localDateTimeToUtc(dateKeyFromCalendarDate(date), clockOfGridDate(date));
}
