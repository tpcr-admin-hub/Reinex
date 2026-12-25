/* eslint-env node */
/**
 * Creating one lesson with its participants: the only write path of a lesson a person adds
 * (POST /api/calendar/instances and POST /api/lesson-instances). The RPC
 * `create_lesson_with_participants` (setup-sql.js) writes the lesson, the participants and the price
 * in one transaction, and refuses a suspended client and an overlap the user did not see.
 */
import { UUID_PATTERN, normalizeString, withOrgScope } from './org-bff.js';
import { rowExistsInOrg } from './org-row.js';
import { selectInChunks } from './query-chunks.js';
import { withUserMessage } from './user-message.js';

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

function uniqueIds(values) {
  return Array.from(new Set((Array.isArray(values) ? values : []).map((value) => normalizeString(value)).filter(Boolean)));
}

/** The text of an overlap, in the check before saving (calendar-conflicts) and in the refusal. */
export function describeLessonOverlap(type, name = '') {
  if (type === 'instructor_overlap') {
    return `כבר יש שיעור אחר בזמן הזה ${name ? `בהדרכת ${name}` : 'באותו לוח הדרכה'}.`;
  }
  return `כבר יש ל${name || 'לקוח/ה'} שיעור אחר בזמן הזה.`;
}

/**
 * What a create request says about repeats and about overlaps the user chose to continue past, or
 * `{ refusal }`, the body of a 400.
 */
export function readLessonCreateOptions(body) {
  const idempotencyKey = normalizeString(body?.idempotency_key);
  if (idempotencyKey && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return { refusal: { message: 'invalid_idempotency_key' } };
  }
  const acknowledgedInstanceIds = uniqueIds(body?.acknowledged_conflict_instance_ids);
  if (acknowledgedInstanceIds.some((id) => !UUID_PATTERN.test(id))) {
    return { refusal: { message: 'invalid_acknowledged_conflict_instance_ids' } };
  }
  return { idempotencyKey: idempotencyKey || null, acknowledgedInstanceIds };
}

/**
 * The participants of a request, one row per client: `{ client_profile_id, student_id }`. Every id
 * must be of this org. Returns `{ participants }` or `{ refusal }`, the body of a 400; throws when the
 * database cannot answer.
 */
export async function resolveLessonParticipants(client, orgId, { studentIds = [], clientProfileIds = [] }) {
  const wantedStudents = uniqueIds(studentIds);
  const wantedProfiles = uniqueIds(clientProfileIds);
  const refuse = (message) => ({ refusal: { message } });
  if (wantedStudents.some((id) => !UUID_PATTERN.test(id))) return refuse('invalid_student_id');
  if (wantedProfiles.some((id) => !UUID_PATTERN.test(id))) return refuse('invalid_client_profile_id');

  const read = async (table, columns, column, ids) => {
    const { data, error } = await selectInChunks(() => withOrgScope(client, table, orgId).select(columns), column, ids);
    if (error) throw error;
    return data;
  };
  const [students, profiles, linkedStudents] = await Promise.all([
    read('students', 'id, client_profile_id', 'id', wantedStudents),
    read('client_profiles', 'id', 'id', wantedProfiles),
    read('students', 'id, client_profile_id', 'client_profile_id', wantedProfiles),
  ]);

  const profileOfStudent = new Map(students.map((row) => [row.id, row.client_profile_id]));
  if (wantedStudents.some((id) => !profileOfStudent.get(id))) return refuse('invalid_student_id');
  const knownProfiles = new Set(profiles.map((row) => row.id));
  if (wantedProfiles.some((id) => !knownProfiles.has(id))) return refuse('invalid_client_profile_id');

  const studentOfProfile = new Map(linkedStudents.map((row) => [row.client_profile_id, row.id]));
  const byProfile = new Map();
  for (const id of wantedStudents) {
    const profileId = profileOfStudent.get(id);
    if (!byProfile.has(profileId)) byProfile.set(profileId, { client_profile_id: profileId, student_id: id });
  }
  for (const id of wantedProfiles) {
    if (!byProfile.has(id)) byProfile.set(id, { client_profile_id: id, student_id: studentOfProfile.get(id) || null });
  }
  if (byProfile.size === 0) return refuse('missing_or_invalid_participants');
  return { participants: Array.from(byProfile.values()) };
}

/** The body of a 400 when the request names a template that is not of this org, otherwise null. */
export async function checkLessonTemplate(client, orgId, templateId) {
  if (!templateId) return null;
  return (await rowExistsInOrg(client, 'lesson_templates', orgId, templateId))
    ? null
    : { message: 'invalid_template_id' };
}

function joinNames(rows, namesClients) {
  const names = namesClients ? rows.map((row) => normalizeString(row?.name)).filter(Boolean) : [];
  return names.length > 0 ? names.join(', ') : 'לקוח/ה';
}

/** The body of the 409 for an RPC outcome that refused, or null when the lesson exists. */
export function lessonCreateRefusal(result, { namesClients = true } = {}) {
  if (result?.outcome === 'suspended') {
    return withUserMessage({
      message: `אי אפשר לקבוע שיעור בתאריך הזה: יש השהיה בתוקף ל${joinNames(result.clients, namesClients)}.`,
      code: 'client_suspended_on_date',
    });
  }
  if (result?.outcome === 'conflict') {
    return withUserMessage({
      message: 'השיעור לא נשמר: יש שיעור אחר בזמן הזה.',
      code: 'lesson_overlap',
      conflicts: (result.conflicts || []).map(({ name, ...conflict }) => ({
        ...conflict,
        message: describeLessonOverlap(conflict.type, conflict.type === 'instructor_overlap' || namesClients ? name : ''),
      })),
    });
  }
  return null;
}

/**
 * Writes the lesson. `lesson` holds the lesson_instances fields the RPC takes, all checked by the
 * caller. A participant's `agreed_price_agorot` is the price typed for this lesson, or null.
 * `namesClients` is false for an instructor: a refusal does not name clients. Returns
 * `{ lesson, created }` or `{ refusal }`, the body of a 409; throws on a database error, and then
 * nothing was written.
 */
export async function createLessonWithParticipants(client, orgId, {
  lesson,
  participants,
  idempotencyKey = null,
  acknowledgedInstanceIds = [],
  userId,
  namesClients = true,
}) {
  const { data, error } = await client.rpc('create_lesson_with_participants', {
    p_org_id: orgId,
    p_lesson: lesson,
    p_participants: participants,
    p_idempotency_key: idempotencyKey,
    p_acknowledged_instance_ids: acknowledgedInstanceIds,
    p_actor_user_id: userId,
  });
  if (error) throw error;
  const refusal = lessonCreateRefusal(data, { namesClients });
  if (refusal) return { refusal };
  if (!data?.lesson?.id) throw new Error('create_lesson_with_participants returned no lesson');
  return { lesson: data.lesson, created: data.outcome === 'created' };
}
