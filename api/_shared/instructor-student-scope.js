import { normalizeString, withOrgScope } from './org-bff.js';
import { resolveActorInstructorId } from './calendar-editing.js';
import { selectInChunks } from './query-chunks.js';
import { addDays, localDateRangeUtc, todayKey } from './local-time.js';

/** How long after a single lesson its student stays visible: time to write the lesson up. */
export const SINGLE_LESSON_VISIBLE_DAYS = 60;

const PAGE_SIZE = 1000;

/**
 * Returns all student IDs visible to a given instructor via their active templates.
 * Covers both single-student templates (lesson_templates.student_id) and
 * multi-student group templates (lesson_template_participants).
 *
 * The argument is the instructor's **employee** id ("Employees".id), not the auth user id: the two
 * are different. For the signed-in user, use fetchStudentIdsForSignedInInstructor.
 *
 * @param {object} tenantClient - Supabase client (the service-role client: RLS is bypassed)
 * @param {string} instructorEmployeeId - The instructor's employee record ID
 * @param {{ orgId: string }} options - The organisation the request is signed in to; required
 */
export async function fetchStudentIdsByInstructor(tenantClient, instructorEmployeeId, { orgId } = /** @type {any} */ ({})) {
  if (!normalizeString(orgId)) {
    return { studentIds: [], error: new Error('fetchStudentIdsByInstructor needs the organisation id') };
  }
  if (!instructorEmployeeId) {
    return { studentIds: [], error: null };
  }

  const scope = (table) => withOrgScope(tenantClient, table, orgId);

  // Step 1: find all active template IDs (and direct student_id) for this instructor
  const { data: templates, error } = await scope('lesson_templates')
    .select('id, student_id')
    .eq('instructor_employee_id', instructorEmployeeId)
    .eq('is_active', true);

  if (error) {
    return { studentIds: [], error };
  }

  const directStudentIds = (templates || []).map((r) => normalizeString(r.student_id)).filter(Boolean);
  const templateIds = (templates || []).map((r) => r.id).filter(Boolean);

  // Step 2: collect students linked via lesson_template_participants (group templates)
  const { data: participants, error: participantError } = await selectInChunks(
    () => scope('lesson_template_participants').select('student_id')
      .or(`valid_until.is.null,valid_until.gte.${todayKey()}`),
    'template_id',
    templateIds,
  );

  if (participantError) {
    return { studentIds: [], error: participantError };
  }

  const participantStudentIds = (participants || []).map((r) => normalizeString(r.student_id)).filter(Boolean);
  const studentIds = Array.from(new Set([...directStudentIds, ...participantStudentIds]));
  return { studentIds, error: null };
}

/**
 * The students of the instructor's single lessons: lessons they teach that do not come from an active
 * template of their own (a one-time lesson, or another instructor's lesson they were given). From the
 * moment the lesson is in the calendar until SINGLE_LESSON_VISIBLE_DAYS after it. A cancelled lesson,
 * or a participant who cancelled, gives no access. One who did not come does: a lesson whose only
 * participant did not come is saved as cancelled too, and the instructor still writes it up.
 */
export async function fetchSingleLessonStudentIds(tenantClient, instructorEmployeeId, { orgId, today = todayKey() } = /** @type {any} */ ({})) {
  if (!normalizeString(orgId)) {
    return { studentIds: [], error: new Error('fetchSingleLessonStudentIds needs the organisation id') };
  }
  if (!instructorEmployeeId) return { studentIds: [], error: null };
  const scope = (table) => withOrgScope(tenantClient, table, orgId);

  const { data: templates, error: templatesError } = await scope('lesson_templates')
    .select('id')
    .eq('instructor_employee_id', instructorEmployeeId)
    .eq('is_active', true);
  if (templatesError) return { studentIds: [], error: templatesError };
  const ownTemplateIds = new Set((templates || []).map((row) => row.id));

  const firstDay = addDays(today, -SINGLE_LESSON_VISIBLE_DAYS);
  const { startIso } = localDateRangeUtc(firstDay, firstDay);
  const lessonIds = [];
  const cancelledLessonIds = new Set();
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await scope('lesson_instances')
      .select('id, template_id, status')
      .eq('instructor_employee_id', instructorEmployeeId)
      .gte('datetime_start', startIso)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) return { studentIds: [], error };
    for (const lesson of data || []) {
      if (ownTemplateIds.has(lesson.template_id)) continue;
      lessonIds.push(lesson.id);
      if (String(lesson.status || '').startsWith('cancelled')) cancelledLessonIds.add(lesson.id);
    }
    if (!data || data.length < PAGE_SIZE) break;
  }

  const { data: participants, error: participantsError } = await selectInChunks(
    () => scope('lesson_participants').select('id, lesson_instance_id, student_id, participant_status').order('id', { ascending: true }),
    'lesson_instance_id',
    lessonIds,
    { pageSize: PAGE_SIZE },
  );
  if (participantsError) return { studentIds: [], error: participantsError };
  const studentIds = (participants || [])
    .filter((row) => row.participant_status === 'no_show'
      || (!cancelledLessonIds.has(row.lesson_instance_id) && !String(row.participant_status || '').startsWith('cancelled')))
    .map((row) => normalizeString(row.student_id))
    .filter(Boolean);
  return { studentIds: Array.from(new Set(studentIds)), error: null };
}

/**
 * The students the signed-in instructor may see: their employee row in this organisation
 * (resolveActorInstructorId, by "Employees".user_id), then the students of that employee's active
 * templates and of their single lessons (fetchSingleLessonStudentIds).
 * A user with no employee row in the organisation sees no students.
 *
 * @returns {Promise<{ studentIds: string[], instructorId: string, error: any }>}
 */
export async function fetchStudentIdsForSignedInInstructor(tenantClient, userId, { orgId } = /** @type {any} */ ({})) {
  if (!normalizeString(orgId)) {
    return { studentIds: [], instructorId: '', error: new Error('fetchStudentIdsForSignedInInstructor needs the organisation id') };
  }
  const { instructorId, error: instructorError } = await resolveActorInstructorId(tenantClient, orgId, userId);
  if (instructorError) {
    return { studentIds: [], instructorId: '', error: instructorError };
  }
  if (!instructorId) {
    return { studentIds: [], instructorId: '', error: null };
  }
  const [assigned, single] = await Promise.all([
    fetchStudentIdsByInstructor(tenantClient, instructorId, { orgId }),
    fetchSingleLessonStudentIds(tenantClient, instructorId, { orgId }),
  ]);
  const error = assigned.error || single.error || null;
  const studentIds = error ? [] : Array.from(new Set([...assigned.studentIds, ...single.studentIds]));
  return { studentIds, instructorId, error };
}
