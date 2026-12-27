/**
 * The uptime monitor: a Cloudflare Worker that asks GET /api/health/ready every five minutes and
 * sends email through Brevo. It runs outside Azure and Supabase, so it still works when they do not.
 *
 *   - A problem, another problem, or the end of one: to ALERT_TO, once, after two equal checks in a row.
 *   - Once a day from 08:00 local time: "the monitor works", to DAILY_TO. A day without it means that
 *     the monitor itself stopped.
 *
 * The state is saved only after the email was accepted, so an email that failed is sent on the next run.
 * Setup and settings: README.md.
 */
import { localDateKey, localParts, localTime } from '../../api/_shared/local-time.js';

const STATE_KEY = 'state';
const CHECKS_IN_A_ROW = 2;
const DAILY_FROM_HOUR = 8;
const CHECK_TIMEOUT_MS = 30 * 1000;
const READY = 'ready';
const NO_ANSWER = 'no_answer';

/** The codes of api/health-ready/readiness.js, and no_answer for anything else. */
export const PROBLEMS = {
  no_answer: 'האתר או השרת לא עונים',
  settings_incomplete: 'חסרה הגדרה במערכת, או שהיא לא תקינה',
  database_unavailable: 'מסד הנתונים לא עונה',
  schema_behind: 'מסד הנתונים לא עודכן לגרסה שעלתה',
  backup_overdue: 'לא הושלם גיבוי ב־26 השעות האחרונות. המערכת עצמה עובדת',
};

const REQUIRED = ['READY_URL', 'BREVO_API_KEY', 'SENDER_EMAIL', 'DAILY_TO', 'ALERT_TO'];

/** 'ready', or the code of the problem. A page that is not the readiness answer is no answer. */
export async function checkReady(url, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    const { message } = await response.json();
    if (response.status === 200 && message === READY) return READY;
    return response.status === 503 && Object.hasOwn(PROBLEMS, message) ? message : NO_ANSWER;
  } catch {
    return NO_ANSWER;
  }
}

/**
 * What one check changes. `reported` is the last code an email told about; `seen`, `count` and `since`
 * are the code the latest checks gave, how many in a row (up to two) and when it began.
 * @returns {{ state: object, change: null | { from: string, to: string, since: string } }}
 */
export function afterCheck(previous, code, now) {
  const { reported = READY, seen = null, count = 0, since = null, downSince = null, dailyOn = null } = previous || {};
  const same = seen === code;
  const state = {
    reported, seen: code, count: same ? Math.min(count + 1, CHECKS_IN_A_ROW) : 1, since: same ? since : now.toISOString(), downSince, dailyOn,
  };
  if (state.count < CHECKS_IN_A_ROW || code === reported) return { state, change: null };
  state.reported = code;
  if (code === READY) state.downSince = null;
  else if (reported === READY) state.downSince = state.since;
  return { state, change: { from: reported, to: code, since: code === READY ? downSince : state.since } };
}

/** The local day of the daily email that is due now, or null. */
export function dailyDue(state, now) {
  const today = localDateKey(now);
  return localParts(now).hour >= DAILY_FROM_HOUR && state.dailyOn !== today ? today : null;
}

const at = (iso) => `${localDateKey(iso).split('-').reverse().join('.')} בשעה ${localTime(iso)}`;

export function changeEmail({ from, to, since }, now) {
  if (to === READY) {
    return {
      subject: 'Reinex חזרה לעבוד כרגיל',
      text: `הבעיה נפתרה. היא הייתה: ${PROBLEMS[from]}.\nהתחילה: ${at(since)}.\nהבדיקה תקינה: ${at(now)}.`,
    };
  }
  return {
    subject: `Reinex: ${PROBLEMS[to]}`,
    text: `${PROBLEMS[to]}.\nהתחיל: ${at(since)}.\nקוד: ${to}\n\nמה עושים: docs/runbooks/outage.md בריפו.\nהודעה נוספת תישלח כשזה ייפתר או כשהבעיה תשתנה.`,
  };
}

export function dailyEmail(state) {
  const problem = state.reported !== READY ? state.reported : null;
  return {
    subject: problem ? `Reinex, עדכון יומי: ${PROBLEMS[problem]}` : 'Reinex, עדכון יומי: הכול תקין',
    text: `${problem ? `${PROBLEMS[problem]}, מאז ${at(state.downSince)}.` : 'המערכת, מסד הנתונים והגיבוי תקינים.'}\nיום בלי המייל הזה: הניטור עצמו הפסיק לעבוד.`,
  };
}

const addresses = (value) => String(value).split(',').map((email) => email.trim()).filter(Boolean);

async function sendEmail(env, to, { subject, text }, fetchImpl) {
  const response = await fetchImpl(`${env.BREVO_BASE_URL || 'https://api.brevo.com/v3'}/smtp/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-key': env.BREVO_API_KEY },
    body: JSON.stringify({
      sender: { email: env.SENDER_EMAIL, name: 'Reinex' },
      to: addresses(to).map((email) => ({ email })),
      subject,
      htmlContent: `<div dir="rtl" style="white-space:pre-line">${text}</div>`,
      textContent: text,
    }),
  });
  // The status only: the log must not hold addresses.
  if (!response.ok) throw new Error(`email_failed_${response.status}`);
}

export async function runMonitor(env, { now = new Date(), fetchImpl = fetch } = {}) {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length) throw new Error(`missing settings: ${missing.join(', ')}`);

  const saved = await env.STATE.get(STATE_KEY, 'json');
  const { state, change } = afterCheck(saved, await checkReady(env.READY_URL, fetchImpl), now);
  let current = saved;
  const save = async (next) => {
    if (JSON.stringify(next) !== JSON.stringify(current)) await env.STATE.put(STATE_KEY, JSON.stringify(next));
    current = next;
  };

  if (change) await sendEmail(env, env.ALERT_TO, changeEmail(change, now), fetchImpl);
  await save(state);

  const today = dailyDue(state, now);
  if (!today) return;
  await sendEmail(env, env.DAILY_TO, dailyEmail(state), fetchImpl);
  await save({ ...state, dailyOn: today });
}

export default {
  scheduled: (_event, env) => runMonitor(env),
};
