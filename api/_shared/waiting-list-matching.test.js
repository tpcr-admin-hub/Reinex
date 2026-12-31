/* eslint-env node */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCapabilityMap,
  buildInstructorMap,
  buildLiveWaitingListMatches,
  buildTemplatesByInstructorDay,
  packWaitingListMatches,
} from './waiting-list-matching.js';
import { unpackWaitingListMatches } from '../../src/features/waiting-list/lib/unpack-matches.js';

const NOW = new Date('2026-05-05T10:00:00Z');

function baseEntry(overrides = {}) {
  return {
    id: overrides.id || 'entry-1',
    client_profile_id: 'profile-1',
    student_id: '',
    desired_service_id: 'service-1',
    preferred_days: [1],
    preferred_times: [{ day: 1, ranges: [{ start: '09:00', end: '11:00' }] }],
    priority_flag: false,
    status: 'open',
    created_at: '2026-04-25T10:00:00Z',
    service: { id: 'service-1', name: 'Speech', duration_minutes: 60 },
    client_profile: { first_name: 'Dana', last_name: 'Levi' },
    ...overrides,
  };
}

function buildContext({ templates = [], maxStudents = 2 } = {}) {
  const instructorRows = [{ id: 'inst-1', first_name: 'Noa', last_name: 'Cohen' }];
  const capabilityRows = [{
    employee_id: 'inst-1',
    service_id: 'service-1',
    max_students: maxStudents,
    availability_windows: [{ day: 1, start: '09:00', end: '12:00' }],
  }];
  const serviceDurationMap = new Map([['service-1', 60]]);
  return {
    capabilityMap: buildCapabilityMap(capabilityRows, serviceDurationMap),
    instructorMap: buildInstructorMap(instructorRows),
    validTemplates: templates,
    templatesByInstructorDay: buildTemplatesByInstructorDay(templates),
  };
}

test('capacity mode suggests under-capacity existing templates', () => {
  const context = buildContext({
    templates: [{
      id: 'template-1',
      student_id: 'student-1',
      instructor_employee_id: 'inst-1',
      service_id: 'service-1',
      day_of_week: 1,
      time_of_day: '09:00',
      duration_minutes: 60,
    }],
    maxStudents: 2,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry()],
    mode: 'capacity',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 1);
  assert.equal(result.template_matches['template-1'].count, 1);
});

test('capacity mode excludes full templates', () => {
  const context = buildContext({
    templates: [
      {
        id: 'template-1',
        student_id: 'student-1',
        instructor_employee_id: 'inst-1',
        service_id: 'service-1',
        day_of_week: 1,
        time_of_day: '09:00',
        duration_minutes: 60,
      },
      {
        id: 'template-2',
        student_id: 'student-2',
        instructor_employee_id: 'inst-1',
        service_id: 'service-1',
        day_of_week: 1,
        time_of_day: '09:00',
        duration_minutes: 60,
      },
    ],
    maxStudents: 2,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry()],
    mode: 'capacity',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 0);
  assert.deepEqual(result.template_matches, {});
});

test('capacity mode counts the students of a group template, not the templates', () => {
  const groupTemplate = (studentIds) => ({
    id: 'template-1',
    student_id: null,
    participants: studentIds.map((place) => (typeof place === 'string' ? { student_id: place } : place)),
    instructor_employee_id: 'inst-1',
    service_id: 'service-1',
    day_of_week: 1,
    time_of_day: '09:00',
    duration_minutes: 60,
  });
  const match = (studentIds, entry = {}) => buildLiveWaitingListMatches({
    entries: [baseEntry(entry)],
    mode: 'capacity',
    now: NOW,
    ...buildContext({ templates: [groupTemplate(studentIds)], maxStudents: 3 }),
  });

  const [suggestion] = match(['student-1', 'student-2']).template_matches['template-1'].candidates;
  assert.equal(suggestion.current_students, 2);
  assert.equal(suggestion.available_seats, 1);
  assert.deepEqual(match(['student-1', 'student-2', 'student-3']).template_matches, {}, 'a full group');
  const left = { student_id: 'student-3', valid_until: '2020-01-01' };
  assert.equal(match(['student-1', 'student-2', left]).template_matches['template-1'].candidates[0].available_seats, 1, 'a client who left frees the place');
  assert.deepEqual(match(['student-1'], { student_id: 'student-1' }).template_matches, {}, 'already in it');
});

test('capacity mode excludes templates outside explicit preferred hours', () => {
  const context = buildContext({
    templates: [{
      id: 'template-1',
      student_id: 'student-1',
      instructor_employee_id: 'inst-1',
      service_id: 'service-1',
      day_of_week: 1,
      time_of_day: '11:00',
      duration_minutes: 60,
    }],
    maxStudents: 2,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ preferred_times: [{ day: 1, ranges: [{ start: '09:00', end: '10:00' }] }] })],
    mode: 'capacity',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 0);
  assert.deepEqual(result.template_matches, {});
});

test('capacity mode allows day-only entries without explicit hour restrictions', () => {
  const context = buildContext({
    templates: [{
      id: 'template-1',
      student_id: 'student-1',
      instructor_employee_id: 'inst-1',
      service_id: 'service-1',
      day_of_week: 1,
      time_of_day: '11:00',
      duration_minutes: 60,
    }],
    maxStudents: 2,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ preferred_times: [] })],
    mode: 'capacity',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 1);
  assert.equal(result.template_matches['template-1'].count, 1);
});

test('clear-space mode suggests empty availability windows and excludes overlaps', () => {
  const context = buildContext({
    templates: [{
      id: 'template-1',
      student_id: 'student-1',
      instructor_employee_id: 'inst-1',
      service_id: 'service-1',
      day_of_week: 1,
      time_of_day: '09:00',
      duration_minutes: 60,
    }],
    maxStudents: 3,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry()],
    mode: 'clear_space',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 1);
  assert.ok(result.candidates.length > 0);
  assert.equal(result.candidates.some((candidate) => candidate.time_of_day === '09:00'), false);
});

test('clear-space mode rounds off-grid preferred starts up to the next 15 minute slot', () => {
  const context = buildContext({
    templates: [],
    maxStudents: 3,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ preferred_times: [{ day: 1, ranges: [{ start: '09:06', end: '10:01' }] }] })],
    mode: 'clear_space',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 1);
  assert.equal(result.candidates[0].time_of_day, '09:15');
});

test('closed and matched entries are excluded', () => {
  const context = buildContext();

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ id: 'closed', status: 'closed' }), baseEntry({ id: 'matched', status: 'matched' })],
    mode: 'clear_space',
    now: NOW,
    ...context,
  });

  assert.equal(result.summary.matchable_entries, 0);
  assert.deepEqual(result.candidates, []);
});

test('summary counts unique entries, not every free stretch', () => {
  const context = buildContext({
    templates: [],
    maxStudents: 3,
  });

  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ preferred_times: [{ day: 1, ranges: [{ start: '09:00', end: '10:00' }, { start: '11:00', end: '12:00' }] }] })],
    mode: 'clear_space',
    now: NOW,
    ...context,
  });

  assert.equal(result.candidates.length, 2);
  assert.equal(result.summary.matchable_entries, 1);
});

test('an instructor with a free day does not push the free hours of the others out of the list', () => {
  const instructorRows = [1, 2, 3].map((index) => ({ id: `inst-${index}`, first_name: `Teacher ${index}`, last_name: 'Cohen' }));
  const capabilityRows = instructorRows.map((row) => ({
    employee_id: row.id, service_id: 'service-1', max_students: 1, availability_windows: [{ day: 1, start: '08:00', end: '18:00' }],
  }));
  const templates = [{ id: 't', instructor_employee_id: 'inst-2', service_id: 'service-1', day_of_week: 1, time_of_day: '12:00', duration_minutes: 60 }];
  const result = buildLiveWaitingListMatches({
    entries: [baseEntry({ preferred_times: [] })],
    mode: 'clear_space',
    now: NOW,
    capabilityMap: buildCapabilityMap(capabilityRows, new Map([['service-1', 60]])),
    instructorMap: buildInstructorMap(instructorRows),
    validTemplates: templates,
    templatesByInstructorDay: buildTemplatesByInstructorDay(templates),
  });
  assert.deepEqual(result.candidates.map((row) => [row.instructor_id, row.time_of_day, row.latest_time_of_day]).sort(), [
    ['inst-1', '08:00', '17:00'],
    ['inst-2', '08:00', '11:00'],
    ['inst-2', '13:00', '17:00'],
    ['inst-3', '08:00', '17:00'],
  ]);
  assert.match(result.candidates[0].match_reason, /בין 08:00 ל-/);
});

test('a free hour that fits many people lists all of them, whoever waits longest first', () => {
  const context = buildContext({ templates: [], maxStudents: 1 });
  const entries = Array.from({ length: 30 }, (_, index) => baseEntry({
    id: `entry-${index}`, preferred_times: [], priority_flag: index === 5, created_at: new Date(Date.UTC(2026, 3, 30 - index)).toISOString(),
  }));
  const result = buildLiveWaitingListMatches({ entries, mode: 'clear_space', now: NOW, ...context });
  const longestFirst = entries.map((entry) => entry.id).reverse();
  assert.deepEqual(result.candidates.map((row) => row.entry_id), longestFirst, 'an urgent one keeps the place of their wait');
  assert.deepEqual(result.entries.map((row) => row.entry_id), longestFirst);
});

test('the packed answer opens to the same matches, and names each person once', () => {
  const template = { id: 'template-1', student_id: 'student-1', instructor_employee_id: 'inst-1', service_id: 'service-1', day_of_week: 1, time_of_day: '09:00', duration_minutes: 60 };
  const entries = Array.from({ length: 20 }, (_, index) => baseEntry({ id: `entry-${index}`, preferred_times: [], client_profile: { first_name: `Dana ${index}` } }));
  for (const mode of ['capacity', 'clear_space']) {
    const result = buildLiveWaitingListMatches({ entries, mode, now: NOW, ...buildContext({ templates: [template], maxStudents: 3 }) });
    const packed = packWaitingListMatches(result);
    const opened = unpackWaitingListMatches(JSON.parse(JSON.stringify(packed)));
    const plain = (candidate) => Object.fromEntries(Object.entries(candidate).filter(([field]) => field !== 'score'));
    assert.deepEqual(opened.candidates, result.candidates.map(plain));
    assert.deepEqual(opened.template_matches, Object.fromEntries(Object.entries(result.template_matches)
      .map(([id, bucket]) => [id, { count: 20, candidates: bucket.candidates.map(plain) }])));
    assert.equal(packed.people.length, 20);
    assert.equal(packed.fits.length, 1);
  }
  assert.deepEqual(unpackWaitingListMatches(null), { template_matches: {}, candidates: [] });
});
