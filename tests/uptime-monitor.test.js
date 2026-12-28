/** The uptime monitor (tools/monitor/worker.js): which emails go out, to whom, and when none does. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { PROBLEMS, checkReady, runMonitor } from '../tools/monitor/worker.js';

const json = (status, body) => new Response(JSON.stringify(body), { status });
const OK = () => json(200, { message: 'ready' });
const problem = (message) => () => json(503, { message });
const DOWN = () => { throw new TypeError('fetch failed'); };

/** A Worker with its state in memory. `run(answer, time)` is one scheduled run; it returns the emails sent. */
function monitor({ dailyOn = '2027-01-10' } = {}) {
  let saved = dailyOn ? JSON.stringify({ reported: 'ready', seen: 'ready', count: 2, since: '2027-01-01T00:00:00.000Z', downSince: null, dailyOn }) : null;
  const world = { writes: 0, mailStatus: 201 };
  const env = {
    READY_URL: 'https://site.test/api/health/ready', BREVO_API_KEY: 'key', SENDER_EMAIL: 'from@example.test',
    DAILY_TO: 'work@example.test', ALERT_TO: 'work@example.test, home@example.test',
    STATE: { get: async () => JSON.parse(saved), put: async (_key, value) => { world.writes += 1; saved = value; } },
  };
  world.env = env;
  world.run = async (answer, time) => {
    const emails = [];
    await runMonitor(env, {
      now: new Date(`2027-01-10T${time}:00+02:00`),
      fetchImpl: async (url, options) => {
        if (url === env.READY_URL) return answer();
        if (world.mailStatus >= 400) return json(world.mailStatus, {});
        const mail = JSON.parse(options.body);
        emails.push({ to: mail.to.map((row) => row.email), subject: mail.subject, text: mail.textContent });
        return json(201, {});
      },
    });
    return emails;
  };
  return world;
}

describe('an alert', () => {
  it('goes to both addresses once, after two failures in a row, and again when it is over', async () => {
    const world = monitor();
    assert.deepEqual(await world.run(DOWN, '10:00'), []);
    const [alert, ...more] = await world.run(DOWN, '10:05');
    assert.equal(more.length, 0);
    assert.deepEqual(alert.to, ['work@example.test', 'home@example.test']);
    assert.equal(alert.subject, `Reinex: ${PROBLEMS.no_answer}`);
    assert.match(alert.text, /10\.01\.2027 בשעה 10:00/);
    assert.deepEqual(await world.run(DOWN, '10:10'), []);
    assert.deepEqual(await world.run(OK, '10:15'), []);
    const [over] = await world.run(OK, '10:20');
    assert.deepEqual(over.to, alert.to);
    assert.match(over.subject, /חזרה לעבוד/);
    assert.match(over.text, /10:00[\s\S]*10:20/);
  });

  it('is not sent for one failure between good checks', async () => {
    const world = monitor();
    for (const [answer, time] of [[DOWN, '10:00'], [OK, '10:05'], [DOWN, '10:10'], [OK, '10:15'], [OK, '10:20']]) {
      assert.deepEqual(await world.run(answer, time), []);
    }
  });

  it('is sent when another problem replaces the one already reported: a late backup does not hide an outage', async () => {
    const world = monitor();
    await world.run(problem('backup_overdue'), '10:00');
    assert.match((await world.run(problem('backup_overdue'), '10:05'))[0].subject, /גיבוי/);
    await world.run(problem('database_unavailable'), '10:10');
    assert.equal((await world.run(problem('database_unavailable'), '10:15'))[0].subject, `Reinex: ${PROBLEMS.database_unavailable}`);
  });

  it('that could not be sent is sent on the next run', async () => {
    const world = monitor();
    await world.run(DOWN, '10:00');
    world.mailStatus = 500;
    await assert.rejects(world.run(DOWN, '10:05'), /email_failed_500/);
    world.mailStatus = 201;
    assert.equal((await world.run(DOWN, '10:10')).length, 1);
  });
});

describe('the daily email', () => {
  it('goes once a day from 08:00 local time, to the daily address only', async () => {
    const world = monitor({ dailyOn: '2027-01-09' });
    assert.deepEqual(await world.run(OK, '07:55'), []);
    const [daily] = await world.run(OK, '08:00');
    assert.deepEqual(daily.to, ['work@example.test']);
    assert.match(daily.subject, /הכול תקין/);
    assert.deepEqual(await world.run(OK, '08:05'), []);
  });

  it('says what is wrong while a problem lasts', async () => {
    const world = monitor({ dailyOn: '2027-01-09' });
    await world.run(DOWN, '07:00');
    await world.run(DOWN, '07:05');
    const [daily] = await world.run(DOWN, '08:00');
    assert.match(daily.subject, new RegExp(PROBLEMS.no_answer));
    assert.match(daily.text, /07:00/);
  });

  it('is sent by the first run after the setup', async () => {
    assert.equal((await monitor({ dailyOn: null }).run(OK, '12:00')).length, 1);
  });
});

it('the state is written only when it changes, so a quiet day costs no writes', async () => {
  const world = monitor();
  for (const time of ['10:00', '10:05', '10:10']) await world.run(OK, time);
  assert.equal(world.writes, 0);
});

it('a page that is not the readiness answer is no answer, whatever its status', async () => {
  const answers = [new Response('<html>', { status: 200 }), json(200, { message: 'x' }), json(503, { message: 'toString' }), json(500, { message: 'ready' })];
  for (const answer of answers) assert.equal(await checkReady('u', async () => answer), 'no_answer');
});

it('every code the readiness check can give has its words', () => {
  const source = readFileSync(new URL('../api/health-ready/readiness.js', import.meta.url), 'utf8');
  const codes = [...source.matchAll(/problem\('([a-z_]+)'/g)].map((match) => match[1]);
  assert.ok(codes.length >= 4);
  assert.deepEqual([...new Set(codes)].sort(), Object.keys(PROBLEMS).filter((code) => code !== 'no_answer').sort());
});

it('a missing setting stops the run and is named', async () => {
  const world = monitor();
  delete world.env.ALERT_TO;
  await assert.rejects(world.run(OK, '10:00'), /missing settings: ALERT_TO/);
});
