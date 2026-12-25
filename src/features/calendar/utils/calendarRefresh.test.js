import test from 'node:test';
import assert from 'node:assert/strict';
import { CALENDAR_REFRESH_INTERVAL_MS, CALENDAR_RETURN_REFRESH_GAP_MS, shouldRefreshCalendar } from './calendarRefresh.js';

const now = 1_800_000_000_000;
const due = { visible: true, busy: false, lastRefreshAt: now - CALENDAR_REFRESH_INTERVAL_MS, now };

test('a visible, idle calendar loads again once a minute', () => {
  assert.equal(shouldRefreshCalendar(due), true);
  assert.equal(shouldRefreshCalendar({ ...due, lastRefreshAt: now - CALENDAR_REFRESH_INTERVAL_MS + 1 }), false);
});

test('a hidden tab never loads', () => {
  assert.equal(shouldRefreshCalendar({ ...due, visible: false }), false);
  assert.equal(shouldRefreshCalendar({ ...due, visible: false, returned: true }), false);
});

test('an open dialog, a drag or unsaved typing holds the refresh, also when the tab returns', () => {
  assert.equal(shouldRefreshCalendar({ ...due, busy: true }), false);
  assert.equal(shouldRefreshCalendar({ ...due, busy: true, returned: true }), false);
});

test('a tab that returns loads without waiting for the minute, but not on every quick switch', () => {
  const lastRefreshAt = now - CALENDAR_RETURN_REFRESH_GAP_MS;
  assert.equal(shouldRefreshCalendar({ ...due, returned: true, lastRefreshAt }), true);
  assert.equal(shouldRefreshCalendar({ ...due, returned: true, lastRefreshAt: lastRefreshAt + 1 }), false);
});

test('a computer clock that moved back does not stop the refresh', () => {
  assert.equal(shouldRefreshCalendar({ ...due, lastRefreshAt: now + 60 * 60 * 1000 }), true);
});
