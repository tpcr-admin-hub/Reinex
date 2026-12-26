/**
 * The calendar follows the weekly templates and the students' status after a long, mixed sequence of
 * office work, against a local Supabase stack: templates that start, move, change instructor, gain and
 * lose students and end; students who are suspended until a date, leave from a date and come back; and
 * lessons created again and again for ranges that overlap, some of the actions pressed twice together.
 * After each round, in every week: whoever has a place on a date and is active on it is in the lesson,
 * nobody else is, the lesson is where its template is, no lesson is empty or double, and no instructor
 * or student has two lessons at one time.
 *
 * The sequence comes from a seed, so a failure repeats: SCHEDULE_SEED=<number> runs another sequence.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY (a local stack).
 */
import assert from 'node:assert/strict';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';

import calendarGenerate from '../../api/calendar-generate/index.js';
import lessonTemplatesHandler from '../../api/lesson-templates/index.js';
import studentsListHandler from '../../api/students-list/index.js';
import { addDays, localDateKey, localTime } from '../../api/_shared/local-time.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';
import { assertStatus, call, cleanup, readRows, seedOrg, seedStudents } from './calendar-fixture.js';

after(() => cleanupTestOrgs(cleanup));

const SEED = Number(process.env.SCHEDULE_SEED) || 20261226;
const FIRST = '2027-06-06'; // A Sunday; four weeks from it.
const LAST = '2027-07-03';
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'];
const TIMES = ['09:00', '10:00', '11:00', '12:00'];
const weeks = Array.from({ length: 4 }, (_, index) => addDays(FIRST, index * 7));

/** A small seeded generator (mulberry32): the same seed gives the same sequence. */
function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (part) => next() < part, pick: (list) => list[Math.floor(next() * list.length)], int: (from, to) => from + Math.floor(next() * (to - from + 1)) };
}

describe('the calendar after mixed office work', () => {
  const random = createRandom(SEED);
  let org;
  let students;
  const history = [];
  before(async () => {
    org = await seedOrg('schedule', { instructors: 2 });
    students = (await seedStudents(org, 8)).map((student, index) => ({ ...student, name: `student ${index + 1}`, away: null }));
  });

  /** Pressed once, or twice together. Returns the answer that was saved, or null when all were refused. */
  async function press(send) {
    const answers = await Promise.all((random.chance(0.3) ? [1, 2] : [1]).map(send));
    for (const answer of answers) assert.ok(answer.status < 500, `${history.at(-1)}: ${JSON.stringify(answer.body)} ${answer.errors.join(' | ')}`);
    return answers.find((answer) => answer.status < 300) || null;
  }
  const templateCall = (method, body, id) => call(lessonTemplatesHandler, org, { method, body: { future_lessons: 'apply', ...body }, ...(id ? { bindingData: { templateId: id } } : {}) });
  const statusCall = (student, body) => call(studentsListHandler, org, { method: 'PATCH', bindingData: { studentId: student.studentId }, body });
  // By age and not by id, so that a seed always means the same sequence.
  const activeTemplates = async () => (await readRows('lesson_templates', org.orgId)).filter((row) => row.is_active)
    .sort((left, right) => left.created_at.localeCompare(right.created_at));
  /** Whether one of the students has another weekly lesson at that day and hour: the office does not book it. */
  const taken = async (ids, { day_of_week: day, time_of_day: time }, exceptId) => {
    const same = new Set((await activeTemplates()).filter((row) => row.id !== exceptId && row.day_of_week === day && row.time_of_day.slice(0, 5) === time.slice(0, 5)).map((row) => row.id));
    return (await readRows('lesson_template_participants', org.orgId)).some((row) => same.has(row.template_id) && ids.includes(row.student_id));
  };
  const placesIn = async (template) => {
    const inside = new Set((await readRows('lesson_template_participants', org.orgId)).filter((row) => row.template_id === template.id).map((row) => row.student_id));
    return students.map((student) => student.studentId).filter((id) => inside.has(id));
  };
  const randomDate = () => addDays(FIRST, random.int(0, 27));

  const actions = {
    async start() {
      const chosen = students.filter(() => random.chance(0.3)).slice(0, 3);
      if (!chosen.length) return;
      const body = {
        student_ids: chosen.map((student) => student.studentId), instructor_employee_id: random.pick(org.employeeIds), service_id: org.serviceId,
        day_of_week: random.pick(DAYS), time_of_day: random.pick(TIMES), // A Sunday: a lesson moved to a day before its template starts stays in its place, and the office is told.
        valid_from: random.chance(0.7) ? FIRST : random.pick(weeks),
      };
      if (!await taken(body.student_ids, body)) await press(() => templateCall('POST', body));
    },
    async move() {
      // Not one that ends: a lesson whose new day is after the end stays in its place, and the office is told.
      const template = random.pick((await activeTemplates()).filter((row) => !row.valid_until));
      if (!template) return;
      const body = { day_of_week: random.pick(DAYS), time_of_day: random.pick(TIMES), ...(random.chance(0.4) ? { instructor_employee_id: random.pick(org.employeeIds) } : {}) };
      if (!await taken(await placesIn(template), body, template.id)) await press(() => templateCall('PUT', body, template.id));
    },
    async changeStudents() {
      const template = random.pick(await activeTemplates());
      if (!template) return;
      const inside = await placesIn(template);
      const joins = students.map((student) => student.studentId).filter((id) => !inside.includes(id) && random.chance(0.2));
      const leaves = inside.filter(() => random.chance(0.3));
      if (joins.length + leaves.length === 0 || inside.length + joins.length === leaves.length) return;
      if (await taken(joins, template, template.id)) return;
      await press(() => templateCall('PUT', { add_student_ids: joins, remove_student_ids: leaves }, template.id));
    },
    async end() {
      const template = random.pick(await activeTemplates());
      if (template) await press(() => templateCall('DELETE', {}, template.id));
    },
    async suspend() {
      const student = random.pick(students.filter((item) => !item.away));
      if (!student) return;
      const from = randomDate();
      const until = random.chance(0.6) ? addDays(from, random.int(1, 20)) : null;
      if (await press(() => statusCall(student, { is_active: false, effective_date: from, ...(until ? { return_date: until } : {}) }))) student.away = { from, until };
    },
    async leave() {
      const student = random.pick(students.filter((item) => !item.away));
      if (!student) return;
      const from = randomDate();
      if (await press(() => statusCall(student, { is_active: false, leaving: true, effective_date: from }))) student.away = { from, until: null };
    },
    async comeBack() {
      const student = random.pick(students.filter((item) => item.away));
      if (student && await press(() => statusCall(student, { is_active: true }))) student.away = null;
    },
    async create() {
      const [from, until] = [randomDate(), randomDate()].sort();
      const body = { start_date: from, end_date: until, dry_run: false };
      await press(() => call(calendarGenerate, org, { body }));
    },
  };

  async function check(round) {
    const all = await call(calendarGenerate, org, { body: { start_date: FIRST, end_date: LAST, dry_run: false } });
    assertStatus(all, 200);
    const where = `seed ${SEED}, round ${round} (${history.slice(-8).join(', ')})`;
    assert.equal(all.body.summary.apply_errors, 0, where);
    const [templates, places, lessons, participants] = await Promise.all(['lesson_templates', 'lesson_template_participants', 'lesson_instances', 'lesson_participants'].map((table) => readRows(table, org.orgId)));
    const byId = new Map(students.map((student) => [student.studentId, student]));
    const activeOn = (student, date) => !student.away || date < student.away.from || (student.away.until !== null && date >= student.away.until);
    const dateOf = (lesson) => localDateKey(lesson.datetime_start);
    const names = (ids) => ids.map((id) => byId.get(id).name).sort();
    const open = lessons.filter((lesson) => lesson.status !== 'cancelled');
    const inLesson = (lesson) => participants.filter((row) => row.lesson_instance_id === lesson.id).map((row) => row.student_id);

    const expected = [];
    for (const template of templates.filter((row) => row.is_active)) {
      for (const week of weeks) {
        const date = addDays(week, DAYS.indexOf(template.day_of_week));
        if (date < template.valid_from || (template.valid_until && date > template.valid_until)) continue;
        const present = places.filter((row) => row.template_id === template.id && (!row.valid_until || date <= row.valid_until))
          .map((row) => row.student_id).filter((id) => activeOn(byId.get(id), date));
        if (present.length) expected.push(`${date} ${template.time_of_day.slice(0, 5)} ${template.id.slice(0, 8)} ${org.employeeIds.indexOf(template.instructor_employee_id)}: ${names(present).join(', ')}`);
      }
    }
    const found = open.map((lesson) => `${dateOf(lesson)} ${localTime(lesson.datetime_start)} ${lesson.template_id?.slice(0, 8)} ${org.employeeIds.indexOf(lesson.instructor_employee_id)}: ${names(inLesson(lesson)).join(', ')}`);
    assert.deepEqual(found.sort(), expected.sort(), where);

    const busy = open.flatMap((lesson) => [lesson.instructor_employee_id, ...inLesson(lesson)].map((who) => `${who} ${lesson.datetime_start}`));
    assert.equal(new Set(busy).size, busy.length, `${where}: somebody is in two lessons at one time`);
  }

  it('has exactly the lessons that the templates and the students\' status say', async () => {
    const often = ['start', 'start', 'move', 'changeStudents', 'create', ...Object.keys(actions)];
    for (let index = 0; index < 4; index += 1) {
      history.push('start');
      await actions.start();
    }
    await check(0);
    for (let round = 1; round <= 12; round += 1) {
      for (let index = 0; index < 3; index += 1) {
        const name = random.pick(often);
        history.push(name);
        await actions[name]();
      }
      await check(round);
    }
  });
});
