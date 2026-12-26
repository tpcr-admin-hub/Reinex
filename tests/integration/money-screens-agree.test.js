/**
 * Every money screen says the same amounts after a long, mixed day of office work, against a local
 * Supabase stack. A sequence of marks, waivers, payments, adjustments, cancellations, lessons moved to
 * another day, instructor or service, and prices and rates from a date goes through the API, some of them
 * together, and a small model in this file keeps what each client owes and what
 * each instructor earned. The client's wallet, the clients overview, the pay of the month and the
 * fund's month must all agree with the model, to the agora.
 *
 * The sequence comes from a seed, so a failure repeats: MONEY_SEED=<number> runs another sequence.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY. Seeds a new org on
 * each run and refuses any Supabase URL that is not on this machine.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { after, before, describe, it } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import billingHandler from '../../api/billing/index.js';
import attendanceHandler from '../../api/calendar-attendance/index.js';
import adjustmentsHandler from '../../api/payroll-adjustments/index.js';
import payrollHandler from '../../api/payroll/index.js';
import calendarHandler from '../../api/calendar/index.js';
import ratesHandler from '../../api/employee-rates/index.js';
import servicesHandler from '../../api/services/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const SEED = Number(process.env.MONEY_SEED) || 20261226;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  console.error('Missing env vars. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.');
  process.exit(1);
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  console.error('money-screens-agree seeds data; it runs only against a local Supabase stack.');
  process.exit(1);
}

// Seeding is the system's change: history_log needs an actor (api/_shared/history-actor.js).
const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });

async function insertRow(table, row) {
  const { data, error } = await admin.from(table).insert(row).select('*').single();
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data;
}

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

const MONTHS = [{ key: '2026-10', last: '31' }, { key: '2026-11', last: '30' }];
const BILLING = { attended: true, no_show: true, cancelled_student: true, cancelled_clinic: false };
const EARNINGS = { attended: true, no_show: true, cancelled_student: false, cancelled_clinic: false };
const ABSENCES = ['no_show', 'cancelled_student', 'cancelled_clinic'];
const SERVICE_PRICE = 18050;
const PERSONAL_PRICE = 15033; // The first client's own price, from 1 November.
const COPAY = 4510;
const QUOTA = 3; // Lessons the fund approved; the next ones are charged in full.
const BEGINNING = '2000-01-01';
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// What this file created; the after hook removes it (cleanup-test-orgs.js).
const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

describe('the money screens agree after mixed office work (local stack)', () => {
  const seed = {};
  const random = createRandom(SEED);
  const clients = [];
  const instructors = [];
  const services = [];
  const lessons = [];

  async function call(handler, method, body = {}, query = {}, token = seed.token) {
    const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log: Object.assign(() => {}, { error: () => {}, warn: () => {}, info: () => {} }), res: null, bindingData: {} };
    await handler(context, {
      method,
      headers: { authorization: `Bearer ${token}`, 'x-org-id': seed.orgId },
      query: { org_id: seed.orgId, ...query },
      params: {},
      body: { org_id: seed.orgId, ...body },
    });
    const responseBody = context.res?.body;
    return { status: context.res?.status ?? 200, body: typeof responseBody === 'string' ? JSON.parse(responseBody) : responseBody };
  }

  async function read(handler, query) {
    const answer = await call(handler, 'GET', {}, query);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  }

  before(async () => {
    const signUp = async (label) => {
      const email = `${label}-${RUN_ID}@test.local`;
      const password = crypto.randomBytes(12).toString('hex');
      const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error) throw new Error(`create user failed: ${error.message}`);
      cleanup.userIds.push(created.user.id);
      const anon = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
      const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
      if (signInError) throw new Error(`sign in failed: ${signInError.message}`);
      return { id: created.user.id, token: session.session.access_token };
    };
    const office = await signUp('money-agree');
    const manager = await signUp('money-agree-admin'); // Prices are an admin's.
    seed.token = office.token;
    seed.adminToken = manager.token;
    const org = await insertRow('organizations', { name: `money-agree ${RUN_ID}`, slug: `money-agree-${RUN_ID}`, created_by: manager.id });
    seed.orgId = org.id;
    cleanup.orgIds.push(org.id);
    const scoped = (table, row) => insertRow(table, { org_id: org.id, ...row });
    await scoped('org_memberships', { user_id: office.id, role: 'office' });
    await scoped('org_memberships', { user_id: manager.id, role: 'admin' });

    await scoped('SettingsHistory', { key: 'billing_consumption_policy', effective_date: '2000-01-01', settings_value: BILLING });
    await scoped('SettingsHistory', { key: 'instructor_earnings_policy', effective_date: '2000-01-01', settings_value: EARNINGS });
    // The fund covers the first service only.
    for (const [name, minutes, price] of [['רכיבה', 45, SERVICE_PRICE], ['טיפול', 50, 22075]]) {
      const row = await scoped('Services', { name: `${name} ${RUN_ID}`, duration_minutes: minutes });
      await scoped('service_price_history', { service_id: row.id, effective_date: BEGINNING, amount: price });
      services.push({ id: row.id, minutes, prices: [{ from: BEGINNING, amount: price }] });
    }
    const [service] = services;

    for (const [index, basis] of ['lesson_hourly', 'lesson_flat'].entries()) {
      const employee = await scoped('Employees', { first_name: 'מדריך', last_name: `${index}`, employee_id: `ma-${index}-${RUN_ID}` });
      const instructor = { id: employee.id, basis, corrections: [], rates: new Map() };
      for (const [place, item] of services.entries()) {
        const rate = [10001, 6033][index] + place * 707;
        await scoped('RateHistory', { employee_id: employee.id, service_id: item.id, pay_basis: basis, rate, effective_date: BEGINNING });
        await scoped('instructor_service_capabilities', {
          employee_id: employee.id, service_id: item.id, max_students: 5, availability_windows: DAYS.map((day) => ({ day, start: '00:00', end: '23:59' })),
        });
        instructor.rates.set(item, [{ from: BEGINNING, amount: rate }]);
      }
      instructors.push(instructor);
    }

    const provider = await scoped('hmo_providers', { name: `קופה ${RUN_ID}` });
    seed.providerId = provider.id;
    const track = await scoped('hmo_provider_tracks', {
      provider_id: provider.id, service_id: service.id, name: 'מסלול', payment_mode: 'partially_paid_by_hmo', default_post_coverage_policy: 'service_default',
    });
    await scoped('hmo_track_price_history', { track_id: track.id, effective_date: '2000-01-01', customer_charge_amount: COPAY, insurer_claim_amount: 12090 });
    for (let index = 0; index < 5; index += 1) {
      const profile = await scoped('client_profiles', { first_name: 'לקוח', last_name: `${index}` });
      const student = await scoped('students', { client_profile_id: profile.id });
      const client = { id: profile.id, studentId: student.id, fund: index === 4, personal: index === 0, money: [] };
      if (client.personal) {
        await scoped('client_settings_history', { client_profile_id: profile.id, setting_key: 'price', effective_date: '2026-11-01', settings_value: { amount: PERSONAL_PRICE } });
      }
      if (client.fund) {
        await scoped('hmo_authorizations', {
          student_id: student.id, service_id: service.id, provider_id: provider.id, provider_track_id: track.id,
          authorized_lessons: QUOTA, post_coverage_policy: 'service_default', valid_from: '2026-09-01', expires_at: '2027-08-31', status: 'active',
        });
      }
      clients.push(client);
    }

    for (const month of MONTHS) {
      for (let day = 1; day <= 8; day += 1) {
        const instructor = random.pick(instructors);
        const date = `${month.key}-${String(day * 3).padStart(2, '0')}`;
        const lesson = await scoped('lesson_instances', {
          datetime_start: `${date}T10:00:00+02:00`, duration_minutes: 45, instructor_employee_id: instructor.id,
          service_id: service.id, status: 'scheduled', created_source: 'one_time',
        });
        const first = random.int(0, clients.length - 1);
        const participants = [];
        for (let place = 0; place < random.int(1, 3); place += 1) {
          const client = clients[(first + place) % clients.length];
          const row = await scoped('lesson_participants', {
            lesson_instance_id: lesson.id, client_profile_id: client.id, student_id: client.studentId, participant_status: 'scheduled',
          });
          participants.push({ id: row.id, client, status: 'scheduled', waived: false, decision: 'unknown' });
        }
        lessons.push({ id: lesson.id, date, start: '10:00', service, instructor, participants });
      }
    }
  });

  const randomDate = () => `${random.pick(MONTHS).key}-${String(random.int(1, 30)).padStart(2, '0')}`;

  // ---- The office's actions: each one goes through the API and, when it is saved, into the model.

  async function mark(lesson, participant) {
    // A fund's absent client follows the fund's own rules; here they come or the farm cancels.
    const status = random.pick(participant.client.fund ? ['scheduled', 'attended', 'cancelled_clinic'] : ['scheduled', 'attended', 'attended', ...ABSENCES]);
    const absent = ABSENCES.includes(status);
    const waived = absent && random.chance(0.4);
    // A waiver must say whether the instructor was already there.
    const decision = absent ? random.pick([...(waived ? [] : ['unknown']), 'compensated', 'not_compensated']) : 'unknown';
    const { data: row, error } = await admin.from('lesson_participants').select('version').eq('id', participant.id).single();
    assert.ifError(error);
    const answer = await call(attendanceHandler, 'POST', {
      instance_id: lesson.id, participant_id: participant.id, participant_status: status, participant_version: row.version,
      instructor_compensation_decision: decision, ...(absent ? { is_excused: waived, reason: 'בדיקה' } : {}),
    });
    assert.equal(answer.status, 200, `mark ${status}: ${JSON.stringify(answer.body)}`);
    Object.assign(participant, { status, waived, decision });
  }

  async function addMoney(client) {
    const adjustment = random.chance(0.3);
    const amount = random.int(1, 40000);
    const month = random.pick(MONTHS).key;
    const request = {
      action: adjustment ? 'append_manual_debit' : 'append_manual_credit', account_type: 'client_profile', account_ref_id: client.id, amount,
      effective_at: `${month}-15`, source_type: adjustment ? 'manual_adjustment' : 'manual_payment', notes: 'בדיקה', idempotency_key: crypto.randomUUID(),
    };
    // A double click: the same request twice together is one row.
    const answers = await Promise.all((random.chance(0.4) ? [1, 2] : [1]).map(() => call(billingHandler, 'POST', request)));
    for (const answer of answers) assert.ok(answer.status < 300, JSON.stringify(answer.body));
    client.money.push({ id: answers[0].body.transactionId, month, amount: adjustment ? -amount : amount, payment: !adjustment, cancelled: false });
  }

  async function cancelMoney(client) {
    const line = random.pick(client.money.filter((row) => !row.cancelled));
    if (!line) return;
    const answers = await Promise.all((random.chance(0.4) ? [1, 2] : [1]).map(() => call(billingHandler, 'POST', { action: 'reverse_transaction', transaction_id: line.id })));
    for (const answer of answers) assert.ok(answer.status < 300, JSON.stringify(answer.body));
    line.cancelled = true;
  }

  async function correctPay(instructor) {
    const deduction = random.chance(0.4);
    const amount = random.int(1, 90000);
    const month = random.pick(MONTHS).key;
    const answer = await call(adjustmentsHandler, 'POST', {
      employee_id: instructor.id, correction_type: deduction ? 'deduction' : 'bonus', amount: deduction ? -amount : amount, effective_date: `${month}-10`, notes: 'בדיקה', idempotency_key: crypto.randomUUID(),
    });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    instructor.corrections.push({ month, amount: deduction ? -amount : amount });
  }

  /** The office moves a lesson: to another day (also of the other month), instructor or service. */
  async function moveLesson(lesson) {
    const target = {};
    if (random.chance(0.6)) Object.assign(target, { date: randomDate(), start: random.pick(['00:15', '10:00', '23:00']) });
    if (random.chance(0.4)) target.instructor = random.pick(instructors);
    if (random.chance(0.4)) target.service = random.pick(services);
    const answer = await call(calendarHandler, 'PUT', {
      id: lesson.id,
      ...(target.date ? { datetime_start: `${target.date}T${target.start}:00${target.date < '2026-10-25' ? '+03:00' : '+02:00'}` } : {}),
      ...(target.instructor ? { instructor_employee_id: target.instructor.id } : {}),
      ...(target.service ? { service_id: target.service.id } : {}),
    });
    assert.equal(answer.status, 200, `move: ${JSON.stringify(answer.body)}`);
    Object.assign(lesson, target);
  }

  const setFrom = (versions, from, amount) => {
    const same = versions.find((version) => version.from === from);
    if (same) same.amount = amount;
    else versions.push({ from, amount });
  };

  async function changePrice(service) {
    const [from, amount] = [randomDate(), random.int(5000, 30000)];
    const answer = await call(servicesHandler, 'PUT', { id: service.id, default_customer_charge_amount: amount, price_effective_date: from }, {}, seed.adminToken);
    assert.equal(answer.status, 200, `price: ${JSON.stringify(answer.body)}`);
    setFrom(service.prices, from, amount);
  }

  async function changeRate(instructor) {
    const [service, from, amount] = [random.pick(services), randomDate(), random.int(3000, 20000)];
    const answer = await call(ratesHandler, 'POST', {
      employee_id: instructor.id, service_id: service.id, pay_basis: instructor.basis, rate: amount, effective_date: from, replace_existing: true,
    });
    assert.equal(answer.status, 200, `rate: ${JSON.stringify(answer.body)}`);
    setFrom(instructor.rates.get(service), from, amount);
  }

  // ---- The model: the product's rules in a few lines, not the code that computes them.

  const amountOn = (versions, date) => versions.filter((version) => version.from <= date).sort((a, b) => (a.from < b.from ? 1 : -1))[0].amount;
  function lessonPayOf(lesson) {
    const rate = amountOn(lesson.instructor.rates.get(lesson.service), lesson.date);
    return lesson.instructor.basis === 'lesson_flat' ? rate : Math.round((rate * lesson.service.minutes) / 60);
  }
  const monthOf = (lesson) => lesson.date.slice(0, 7);
  const came = (participant) => ['scheduled', 'attended'].includes(participant.status); // A past lesson with no mark counts as attended.
  /** The fund's lessons inside its quota: marked ones first, then past lessons nobody marked, each by date. */
  function coveredRows() {
    const rows = lessons.filter((lesson) => lesson.service === services[0])
      .flatMap((lesson) => lesson.participants.filter((row) => row.client.fund && came(row)).map((row) => ({ row, date: lesson.date, start: lesson.start })));
    const order = ({ row, date, start }) => `${row.status === 'attended' ? 0 : 1} ${date} ${start}`;
    return new Set(rows.sort((a, b) => (order(a) < order(b) ? -1 : 1)).slice(0, QUOTA).map(({ row }) => row));
  }
  function charge(lesson, participant) {
    if (!came(participant) && (participant.waived || !BILLING[participant.status])) return 0;
    if (coveredRows().has(participant)) return COPAY;
    return participant.client.personal && lesson.date >= '2026-11-01' ? PERSONAL_PRICE : amountOn(lesson.service.prices, lesson.date);
  }
  function pays(participant) {
    if (came(participant)) return true;
    if (participant.decision !== 'unknown') return participant.decision === 'compensated';
    return !participant.waived && EARNINGS[participant.status];
  }
  const sum = (list, amountOf) => list.reduce((total, item) => total + amountOf(item), 0);
  const chargesOf = (client, month = '') => sum(lessons.filter((lesson) => !month || monthOf(lesson) === month),
    (lesson) => sum(lesson.participants.filter((row) => row.client === client), (row) => charge(lesson, row)));

  async function compareScreens(step) {
    const [overviews, payrolls, funds, fundMonths, wallets] = await Promise.all([
      Promise.all(MONTHS.map((month) => read(billingHandler, { view: 'clients', month: month.key }))),
      Promise.all(MONTHS.map((month) => read(payrollHandler, { start_date: `${month.key}-01`, end_date: `${month.key}-${month.last}` }))),
      Promise.all(MONTHS.map((month) => read(billingHandler, { view: 'hmo_funds', month: month.key }))),
      Promise.all(MONTHS.map((month) => read(billingHandler, { view: 'hmo_month', month: month.key, hmo_provider_id: seed.providerId }))),
      Promise.all(clients.map((client) => read(billingHandler, { view: 'wallet', client_profile_id: client.id }))),
    ]);
    const where = `seed ${SEED}, ${step}`;
    const covered = coveredRows();
    for (const [index, client] of clients.entries()) {
      const balance = sum(client.money.filter((row) => !row.cancelled), (row) => row.amount) - chargesOf(client);
      const wallet = wallets[index];
      assert.equal(wallet.wallet.balance, balance, `${where}: the wallet of client ${index}`);
      assert.equal(sum(wallet.lines.filter((line) => !line.cancelled_on), (line) => line.amount), balance, `${where}: the lines of client ${index} add up to the balance`);
      for (const [position, month] of MONTHS.entries()) {
        const row = overviews[position].clients.find((item) => item.client_profile_id === client.id);
        assert.equal(row.balance, balance, `${where}: the overview balance of client ${index}`);
        assert.equal(row.charged_in_month, chargesOf(client, month.key), `${where}: client ${index} charged in ${month.key}`);
        const paid = sum(client.money.filter((item) => item.payment && !item.cancelled && item.month === month.key), (item) => item.amount);
        assert.equal(row.paid_in_month, paid, `${where}: client ${index} paid in ${month.key}`);
      }
    }
    for (const [position, month] of MONTHS.entries()) {
      for (const [index, instructor] of instructors.entries()) {
        const row = payrolls[position].employees.find((item) => item.employee_id === instructor.id);
        const lessonPay = sum(lessons.filter((lesson) => monthOf(lesson) === month.key && lesson.instructor === instructor && lesson.participants.some(pays)), lessonPayOf);
        const corrections = sum(instructor.corrections.filter((item) => item.month === month.key), (item) => item.amount);
        assert.equal(row.total_amount, lessonPay + corrections, `${where}: the pay of instructor ${index} in ${month.key}`);
      }
      assert.equal(payrolls[position].totals.total_amount, sum(payrolls[position].employees, (row) => row.total_amount), `${where}: the pay total of ${month.key}`);
      const attended = lessons.filter((lesson) => monthOf(lesson) === month.key && lesson.service === services[0])
        .flatMap((lesson) => lesson.participants.filter((row) => row.client.fund && row.status === 'attended'));
      // The client has no identity number, so each lesson they came to waits for the office with that
      // reason, and a lesson after the quota also says so.
      const expected = attended.map((row) => (covered.has(row) ? 'missing_identity_number' : 'quota_used,missing_identity_number'));
      const waiting = fundMonths[position].lines.filter((line) => line.stage === 'exception');
      assert.deepEqual(waiting.map((line) => line.reasons.join()).sort(), expected.sort(), `${where}: the lessons waiting for the fund in ${month.key}`);
      const rail = funds[position].funds.find((item) => item.provider.id === seed.providerId);
      if (rail) assert.deepEqual(rail.totals, fundMonths[position].totals, `${where}: the funds rail and the fund's month in ${month.key}`);
      else assert.equal(fundMonths[position].lines.length, 0, `${where}: a fund with lessons in ${month.key} is on the rail`);
    }
  }

  it('the screens agree with the model before any mark, and after each round of actions', async () => {
    await compareScreens('before any action');
    for (let round = 1; round <= 5; round += 1) {
      const actions = [];
      // Every participant of a lesson is marked together, as two people at two screens would.
      for (let index = 0; index < 4; index += 1) {
        const lesson = lessons[(round * 5 + index * 3) % lessons.length];
        actions.push(() => Promise.all(lesson.participants.map((participant) => mark(lesson, participant))));
      }
      for (let index = 0; index < 3; index += 1) actions.push(() => addMoney(random.pick(clients)));
      actions.push(() => cancelMoney(random.pick(clients)), () => correctPay(random.pick(instructors)));
      actions.push(() => moveLesson(random.pick(lessons)), () => moveLesson(random.pick(lessons)), () => changePrice(random.pick(services)), () => changeRate(random.pick(instructors)));
      for (const action of actions) await action();
      await compareScreens(`round ${round}`);
    }
  });
});
