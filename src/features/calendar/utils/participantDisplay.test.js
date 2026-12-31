import assert from 'node:assert/strict';
import { test } from 'node:test';

import { participantsStillIn, removalDescription, summarizeReminders } from './participantDisplay.js';

const row = (id, participant_status) => ({ id, participant_status });
const ids = (rows) => participantsStillIn(rows).map((entry) => entry.id);

test('a cancelled participant is not counted in the lesson, an absent one is', () => {
  assert.deepEqual(ids([row('a', 'cancelled_clinic'), row('b', 'scheduled'), row('c', 'cancelled_student'), row('d', 'no_show')]), ['b', 'd']);
});

test('a lesson everyone cancelled keeps its names', () => {
  assert.deepEqual(ids([row('a', 'cancelled_clinic'), row('b', 'cancelled_student')]), ['a', 'b']);
  assert.deepEqual(ids(null), []);
});

test('before a removal the office is told about the regular lesson and a reminder that was sent', () => {
  assert.doesNotMatch(removalDescription(), /השיעור הקבוע|תזכורת/);
  assert.match(removalDescription({ fromTemplate: true }), /השיעור הקבוע לא משתנה/);
  assert.match(removalDescription({ reminderSent: true }), /כבר נשלחה תזכורת/);
});

test('the reminder badge counts every sent message, and turns to confirmations only when there is one', () => {
  const person = (sent, seen = false, participant_status = 'scheduled') => ({ participant_status, reminder_sent: sent, reminder_seen: seen });
  const badge = (...people) => summarizeReminders(people).badge;
  assert.equal(badge(person(false), person(false)), '🔔 0/2');
  assert.equal(badge(person(true), person(false)), '🔔 1/2');
  assert.equal(badge(person(true), person(true)), '🔔 2/2', 'all sent, nobody confirmed yet');
  assert.equal(badge(person(true, true), person(true)), '✅ 1/2');
  assert.equal(badge(person(true, false, 'attended'), person(false)), '🔔 1/2', 'a marked participant keeps the message that was sent');
  assert.equal(badge(person(false, false, 'attended'), person(false)), '🔔 0/1', 'a marked participant with no message needs none');
  assert.equal(summarizeReminders([person(true, true, 'attended')]).shown, false, 'nobody is left to remind');
});
