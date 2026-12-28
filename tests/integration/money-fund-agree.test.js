/**
 * A fund's months stay true after a long, mixed sequence of office work, against a local Supabase stack:
 * lessons marked, submitted, taken back, rejected (the client pays the copay or the full price), submitted
 * again, closed, moved to another month after the submission, and money that arrives and is cancelled;
 * some of them pressed twice together. A small model in this file keeps where each lesson stands. The
 * fund's month, the funds rail, the open balances and each client's wallet must agree with it, to the agora.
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
import calendarHandler from '../../api/calendar/index.js';
import { createActorClient } from '../../api/_shared/history-actor.js';
import { cleanupTestOrgs } from './cleanup-test-orgs.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_ANON_KEY) {
  throw new Error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY of the local stack.');
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(SUPABASE_URL).hostname)) {
  throw new Error('money-fund-agree seeds data; it runs only against a local Supabase stack.');
}

const RUN_ID = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const SEED = Number(process.env.MONEY_SEED) || 20261226;
const MONTHS = ['2026-10', '2026-11'];
const [PRICE, COPAY, CLAIM] = [18050, 4510, 12090];
// Seeding is the system's change: history_log needs an actor (api/_shared/history-actor.js).
const admin = createActorClient({ supabaseUrl: SUPABASE_URL, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY }, { system: 'test_seed' });
const cleanup = { orgIds: [], userIds: [] };
after(() => cleanupTestOrgs(cleanup));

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

async function insertRow(table, row) {
  const { data, error } = await admin.from(table).insert(row).select('*').single();
  if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  return data;
}

describe('a fund\'s months after mixed office work (local stack)', () => {
  const seed = {};
  const random = createRandom(SEED);
  const clients = [];
  const lessons = []; // { id, participantId, client, date, status, stage, month (of the claim), charge }
  const payments = [];

  async function call(handler, method, body = {}, query = {}) {
    const context = { env: { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY }, log: Object.assign(() => {}, { error() {}, warn() {}, info() {} }), res: null, bindingData: {} };
    await handler(context, {
      method, headers: { authorization: `Bearer ${seed.token}`, 'x-org-id': seed.orgId },
      query: { org_id: seed.orgId, ...query }, params: {}, body: { org_id: seed.orgId, ...body },
    });
    const answer = context.res?.body;
    return { status: context.res?.status ?? 200, body: typeof answer === 'string' ? JSON.parse(answer) : answer };
  }
  const read = async (query) => {
    const answer = await call(billingHandler, 'GET', {}, query);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const act = (action, body) => call(billingHandler, 'POST', { action, hmo_provider_id: seed.providerId, ...body });
  /** Pressed once, or twice together; at least one press succeeds, and none fails with an error of ours. */
  async function press(action, body) {
    const answers = await Promise.all((random.chance(0.4) ? [1, 2] : [1]).map(() => act(action, body)));
    for (const answer of answers) assert.ok(answer.status < 500, `${action}: ${JSON.stringify(answer.body)}`);
    const done = answers.find((answer) => answer.status < 300);
    assert.ok(done, `${action}: ${JSON.stringify(answers[0].body)}`);
    return done.body;
  }

  before(async () => {
    const email = `money-fund-${RUN_ID}@test.local`;
    const password = crypto.randomBytes(12).toString('hex');
    const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error) throw error;
    cleanup.userIds.push(created.user.id);
    const browser = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const { data: session, error: signInError } = await browser.auth.signInWithPassword({ email, password });
    if (signInError) throw signInError;
    seed.token = session.session.access_token;
    const org = await insertRow('organizations', { name: `money-fund ${RUN_ID}`, slug: `money-fund-${RUN_ID}`, created_by: created.user.id });
    seed.orgId = org.id;
    cleanup.orgIds.push(org.id);
    const scoped = (table, row) => insertRow(table, { org_id: org.id, ...row });
    await scoped('org_memberships', { user_id: created.user.id, role: 'office' });
    await scoped('SettingsHistory', { key: 'billing_consumption_policy', effective_date: '2000-01-01', settings_value: { attended: true, no_show: true, cancelled_student: true, cancelled_clinic: false } });
    const service = await scoped('Services', { name: 'רכיבה', duration_minutes: 45 });
    await scoped('service_price_history', { service_id: service.id, effective_date: '2000-01-01', amount: PRICE });
    const instructor = await scoped('Employees', { first_name: 'מדריך', last_name: 'א', employee_id: `mf-${RUN_ID}` });
    await scoped('RateHistory', { employee_id: instructor.id, service_id: service.id, pay_basis: 'lesson_flat', rate: 6000, effective_date: '2000-01-01' });
    await scoped('instructor_service_capabilities', {
      employee_id: instructor.id, service_id: service.id, max_students: 5,
      availability_windows: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((day) => ({ day, start: '00:00', end: '23:59' })),
    });
    const provider = await scoped('hmo_providers', { name: 'קופה' });
    seed.providerId = provider.id;
    const track = await scoped('hmo_provider_tracks', { provider_id: provider.id, service_id: service.id, name: 'מסלול', payment_mode: 'partially_paid_by_hmo', default_post_coverage_policy: 'service_default' });
    await scoped('hmo_track_price_history', { track_id: track.id, effective_date: '2000-01-01', customer_charge_amount: COPAY, insurer_claim_amount: CLAIM });
    for (let index = 0; index < 3; index += 1) {
      const profile = await scoped('client_profiles', { first_name: 'לקוח', last_name: `${index}`, identity_number: `1000${index + 4}` });
      const student = await scoped('students', { client_profile_id: profile.id });
      await scoped('hmo_authorizations', {
        student_id: student.id, service_id: service.id, provider_id: provider.id, provider_track_id: track.id,
        authorized_lessons: 60, post_coverage_policy: 'service_default', valid_from: '2026-09-01', expires_at: '2027-08-31', status: 'active',
      });
      clients.push({ id: profile.id, studentId: student.id });
    }
    for (const month of MONTHS) {
      for (let place = 0; place < 9; place += 1) {
        const client = clients[place % clients.length];
        const date = `${month}-${String(place * 3 + 2).padStart(2, '0')}`;
        const lesson = await scoped('lesson_instances', {
          datetime_start: `${date}T10:00:00+02:00`, duration_minutes: 45, instructor_employee_id: instructor.id, service_id: service.id, status: 'scheduled', created_source: 'one_time',
        });
        const row = await scoped('lesson_participants', { lesson_instance_id: lesson.id, client_profile_id: client.id, student_id: client.studentId, participant_status: 'scheduled' });
        lessons.push({ id: lesson.id, participantId: row.id, client, date, status: 'scheduled', stage: '', month: '', charge: '' });
      }
    }
  });

  // ---- The model.

  const claimMonth = (lesson) => (lesson.stage ? lesson.month : lesson.date.slice(0, 7));
  const stageOf = (lesson) => lesson.stage || { scheduled: 'unmarked', attended: 'ready' }[lesson.status] || '';
  const linesOf = (month) => lessons.filter((lesson) => claimMonth(lesson) === month && stageOf(lesson));
  function clientPays(lesson) {
    if (['rejected', 'closed'].includes(lesson.stage)) return lesson.charge === 'full' ? PRICE : COPAY;
    return stageOf(lesson) ? COPAY : 0;
  }
  const submissionId = async (lesson) => {
    const view = await read({ view: 'hmo_month', month: claimMonth(lesson), hmo_provider_id: seed.providerId });
    const line = view.lines.find((item) => item.lesson_participant_id === lesson.participantId);
    return (line?.submission || line?.rejection)?.id;
  };
  const oneOf = (stage) => random.pick(lessons.filter((lesson) => stageOf(lesson) === stage));

  // ---- The office's actions.

  const actions = {
    async mark() {
      const lesson = random.pick(lessons.filter((item) => !item.stage));
      if (!lesson) return;
      const status = random.pick(['attended', 'attended', 'attended', 'cancelled_clinic', 'scheduled']);
      const { data: row } = await admin.from('lesson_participants').select('version').eq('id', lesson.participantId).single();
      const answer = await call(attendanceHandler, 'POST', { instance_id: lesson.id, participant_id: lesson.participantId, participant_status: status, participant_version: row.version, ...(status === 'cancelled_clinic' ? { reason: 'בדיקה' } : {}) });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      lesson.status = status;
    },
    async submit() {
      const month = random.pick(MONTHS);
      const ready = linesOf(month).filter((lesson) => stageOf(lesson) === 'ready' && random.chance(0.7));
      if (!ready.length) return;
      await press('mark_hmo_submitted', { month, lesson_participant_ids: ready.map((lesson) => lesson.participantId) });
      for (const lesson of ready) Object.assign(lesson, { stage: 'submitted', month, charge: '' });
    },
    async takeBack() {
      const lesson = oneOf('submitted');
      if (!lesson) return;
      await press('void_hmo_submission', { submission_id: await submissionId(lesson) });
      // Taking back a second submission leaves the fund's rejection of the first one.
      Object.assign(lesson, lesson.before || { stage: '', month: '', charge: '' }, { before: null });
    },
    async reject() {
      const lesson = oneOf('submitted');
      if (!lesson) return;
      const charge = random.pick(['copay', 'full']);
      await press('reject_hmo_submission', { submission_id: await submissionId(lesson), reason: 'בדיקה', client_charge: charge });
      Object.assign(lesson, { stage: 'rejected', charge, before: null });
    },
    async changeCharge() {
      const lesson = oneOf('rejected');
      if (!lesson) return;
      const charge = random.pick(['copay', 'full']);
      await press('set_hmo_rejection_charge', { submission_id: await submissionId(lesson), client_charge: charge });
      lesson.charge = charge;
    },
    async submitAgain() {
      const lesson = oneOf('rejected');
      if (!lesson) return;
      await press('resubmit_hmo_line', { month: lesson.month, submission_id: await submissionId(lesson) });
      // A new submission is of the lesson as it is today, in today's month of it.
      const { stage, month, charge } = lesson;
      Object.assign(lesson, { stage: 'submitted', month: lesson.date.slice(0, 7), charge: '', before: { stage, month, charge } });
    },
    async close() {
      const lesson = oneOf('rejected');
      if (!lesson) return;
      await press('close_hmo_rejection', { submission_id: await submissionId(lesson), note: 'בדיקה' });
      lesson.stage = 'closed';
    },
    async move() {
      const lesson = random.pick(lessons);
      const date = `${random.pick(MONTHS)}-${String(random.int(1, 30)).padStart(2, '0')}`;
      const answer = await call(calendarHandler, 'PUT', { id: lesson.id, datetime_start: `${date}T${String(random.int(8, 18)).padStart(2, '0')}:00:00${date < '2026-10-25' ? '+03:00' : '+02:00'}` });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      lesson.date = date;
    },
    async receive() {
      const month = random.pick(MONTHS);
      const amount = random.int(1, 60000);
      const saved = await press('record_hmo_payment', { service_month: month, amount, effective_at: `${month}-28`, idempotency_key: crypto.randomUUID() });
      payments.push({ id: saved.transactionId, month, amount, cancelled: false });
    },
    async cancelReceived() {
      const payment = random.pick(payments.filter((item) => !item.cancelled));
      if (!payment) return;
      await press('reverse_transaction', { transaction_id: payment.id });
      payment.cancelled = true;
    },
  };

  const total = (list, amountOf) => list.reduce((sum, item) => sum + amountOf(item), 0);

  async function compare(step) {
    const where = `seed ${SEED}, ${step}`;
    const [views, rails, wallets] = await Promise.all([
      Promise.all(MONTHS.map((month) => read({ view: 'hmo_month', month, hmo_provider_id: seed.providerId }))),
      Promise.all(MONTHS.map((month) => read({ view: 'hmo_funds', month }))),
      Promise.all(clients.map((client) => read({ view: 'wallet', client_profile_id: client.id }))),
    ]);
    for (const [index, month] of MONTHS.entries()) {
      const view = views[index];
      const expectedLines = linesOf(month).map((lesson) => `${lesson.participantId} ${stageOf(lesson)}`).sort();
      assert.deepEqual(view.lines.map((line) => `${line.lesson_participant_id} ${line.stage}`).sort(), expectedLines, `${where}: the lines of ${month}`);
      const submitted = linesOf(month).filter((lesson) => lesson.stage === 'submitted');
      const received = total(payments.filter((item) => item.month === month && !item.cancelled), (item) => item.amount);
      const rejected = linesOf(month).filter((lesson) => lesson.stage === 'rejected').length;
      assert.deepEqual([view.payment.expected, view.payment.received, view.payment.gap], [submitted.length * CLAIM, received, submitted.length * CLAIM - received], `${where}: the money of ${month}`);
      assert.equal(view.payment.can_close_with_gap, submitted.length * CLAIM > received && rejected === 0, `${where}: closing ${month}`);
      assert.equal(view.totals.anomalies, submitted.filter((lesson) => view.lines.find((line) => line.lesson_participant_id === lesson.participantId).moved_to).length, `${where}: only a moved lesson is an anomaly in ${month}`);
      const rail = rails[index].funds.find((item) => item.provider.id === seed.providerId);
      if (rail) assert.deepEqual([rail.totals, rail.payment], [view.totals, view.payment], `${where}: the rail and the month ${month}`);
      else assert.equal(view.lines.length + received, 0, `${where}: a fund with lessons or money in ${month} is on the rail`);
    }
    for (const [index, client] of clients.entries()) {
      const owed = total(lessons.filter((lesson) => lesson.client === client), clientPays);
      assert.equal(wallets[index].wallet.balance, -owed, `${where}: the wallet of client ${index}`);
    }
  }

  it('every screen agrees with where each lesson stands, after each round of actions', async () => {
    await compare('before any action');
    const often = ['mark', 'mark', 'mark', 'submit', 'reject', 'move', 'receive', ...Object.keys(actions)];
    const done = new Set();
    for (let round = 1; round <= 10; round += 1) {
      const names = [];
      for (let index = 0; index < 8; index += 1) names.push(random.pick(often));
      for (const name of names) {
        await actions[name]();
        done.add(name);
      }
      await compare(`round ${round} (${names.join(', ')})`);
    }
    assert.equal(done.size, Object.keys(actions).length, `every action ran: ${[...done].join(', ')}`);
  });
});
