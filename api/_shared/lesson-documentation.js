import { ensureOrgPermissions } from './permissions-utils.js';
import { withOrgScope } from './org-bff.js';
import { selectInChunks } from './query-chunks.js';

/** The participants of a lesson whose session report is expected: who came to a lesson of a service with a report form. */
function reportedParticipants(instance) {
  if (instance.status !== 'completed' || !instance.service?.report_form_id) return [];
  if (instance.metadata?.import?.exclude_from_pending_reports === true) return [];
  return (instance.participants || []).filter((participant) => participant.participant_status === 'attended');
}

/**
 * The documentation state of each lesson, from the saved session reports themselves:
 * 'documented', 'undocumented', or no entry when no report is expected (the feature is off, the
 * service has no report form, or nobody came).
 *
 * @returns {Promise<Map<string, 'documented'|'undocumented'>>}
 */
export async function loadLessonDocumentation(client, orgId, instances) {
  const expected = instances.map((instance) => [instance.id, reportedParticipants(instance)]).filter(([, rows]) => rows.length > 0);
  if (expected.length === 0) return new Map();
  const permissions = await ensureOrgPermissions(client, orgId);
  if (permissions?.session_reports_enabled !== true) return new Map();

  const { data, error } = await selectInChunks(
    () => withOrgScope(client, 'form_submissions', orgId)
      .select('id, lesson_participant_id')
      .eq('source', 'internal')
      .eq('is_legacy', false)
      .is('voided_at', null)
      .order('id', { ascending: true }),
    'lesson_participant_id',
    expected.flatMap(([, rows]) => rows.map((row) => row.id)),
    { pageSize: 1000 },
  );
  if (error) throw error;
  const reported = new Set(data.map((row) => row.lesson_participant_id));
  return new Map(expected.map(([id, rows]) => [id, rows.every((row) => reported.has(row.id)) ? 'documented' : 'undocumented']));
}
