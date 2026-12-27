import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leavingSummary } from './leaving-summary.js';

test('the message after a leaving names only what happened', () => {
  assert.equal(leavingSummary(null), 'העזיבה נרשמה');
  assert.equal(
    leavingSummary({ removed_participant_count: 3, freed_place_count: 1, closed_waiting_count: 0 }),
    'העזיבה נרשמה: 3 מפגשים הוסרו, מקום קבוע אחד התפנה',
  );
  assert.equal(
    leavingSummary({ kept_started_participant_ids: ['a'] }),
    'העזיבה נרשמה. מפגש של היום שכבר התחיל נשאר ביומן, וצריך לסמן בו נוכחות.',
  );
});
