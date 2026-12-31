// What the employee overview shows in its availability section: the weekly working days and the
// employment scope, each only when it is set.
const DAY_LABELS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

const EMPLOYMENT_SCOPE_LABELS = {
  global: 'גלובלי',
  hourly: 'שעתי',
  instructor: 'מדריך',
};

/** "ראשון, שני, רביעי", or '' when no working days are set. */
export function workingDaysText(workingDays) {
  const source = workingDays && typeof workingDays === 'object' && Array.isArray(workingDays.days) ? workingDays.days : workingDays;
  const days = Array.from(new Set((Array.isArray(source) ? source : [])
    .map(Number)
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)))
    .sort((left, right) => left - right);
  return days.map((day) => DAY_LABELS[day]).join(', ');
}

/** The scope in words ("שעתי"), or '' when none is set. An unknown value is shown as it is. */
export function employmentScopeText(scope) {
  const value = String(scope ?? '').trim();
  return value ? (EMPLOYMENT_SCOPE_LABELS[value] || value) : '';
}

/**
 * What the employee does, in words: giving lessons and the role in the org are separate things, and one
 * person may have both. The role is that of the account or of the waiting invitation, when it is known.
 */
export function employeeWorkLabel(teaches, role) {
  const manages = role === 'admin' || role === 'owner';
  if (!teaches) return manages ? 'ניהול' : 'עובד/ת משרד';
  if (manages) return 'מדריך/ה וניהול';
  return role === 'office' ? 'מדריך/ה ומשרד' : 'מדריך/ה';
}

/** Whether the account has an identity number that the card misses or writes differently. Leading zeros do not count. */
export function accountIdentityDiffers(employee) {
  const digits = (value) => String(value ?? '').trim().replace(/^0+/, '');
  const account = digits(employee?.account_identity_number);
  return account !== '' && account !== digits(employee?.identity_number);
}

/** The rows of the availability section: [{ key, label, value }], empty when neither is set. */
export function availabilityFacts(employee) {
  const facts = [];
  const days = workingDaysText(employee?.working_days);
  if (days) facts.push({ key: 'working_days', label: 'ימי עבודה', value: days });
  const scope = employmentScopeText(employee?.employment_scope);
  if (scope) facts.push({ key: 'employment_scope', label: 'היקף העסקה', value: scope });
  return facts;
}

/** The lessons of a period, in all and by employee: also those already marked, without the cancelled ones. */
export function countLessons(instances) {
  const lessons = instances.filter((instance) => instance.status !== 'cancelled');
  const byEmployee = new Map();
  lessons.forEach(({ instructor_employee_id: id }) => byEmployee.set(id, (byEmployee.get(id) ?? 0) + 1));
  return { total: lessons.length, byEmployee };
}

/** What came of a lesson: its status, or 'no_show' when a participant did not come. */
export function lessonOutcome(instance) {
  if (instance?.status === 'no_show') return 'no_show';
  const hasParticipantNoShow = Array.isArray(instance?.participants)
    && instance.participants.some((participant) => participant?.participant_status === 'no_show');
  if (hasParticipantNoShow) return 'no_show';
  return instance?.status || '';
}

/**
 * Every lesson that was not cancelled is on one side of now: `past` when it was marked or has started,
 * else `upcoming`. `waiting` counts the past ones that are still to be marked.
 */
export function splitLessons(instances, now = new Date()) {
  const upcoming = [];
  const past = [];
  let waiting = 0;
  instances.forEach((instance) => {
    const outcome = lessonOutcome(instance);
    if (instance.status === 'scheduled') {
      const started = new Date(instance.datetime_start) < now;
      if (started) waiting += 1;
      (started || outcome === 'no_show' ? past : upcoming).push(instance);
    } else if (outcome === 'completed' || outcome === 'no_show') {
      past.push(instance);
    }
  });
  return { upcoming, past, waiting };
}
