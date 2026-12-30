/* eslint-env node */
import { withOrgScope } from './org-bff.js';
import { todayKey } from './local-time.js';
import { readAllPages, selectInChunks } from './query-chunks.js';

const WAITING_STATUSES = ['new', 'open'];

function rowsOrThrow({ data, error }) {
  if (error) throw error;
  return data || [];
}

/**
 * What uses a service from now on, for the question before it is disabled: its weekly lessons that did
 * not end and their students, the scheduled lessons ahead with the last one, and who waits for it.
 */
export async function loadServiceUsage(client, orgId, serviceId, { now = new Date() } = {}) {
  const today = todayKey(undefined, now);
  const [templates, lessons, waiting] = await Promise.all([
    readAllPages(() => withOrgScope(client, 'lesson_templates', orgId)
      .select('id, student_id').eq('service_id', serviceId).eq('is_active', true)
      .or(`valid_until.is.null,valid_until.gte.${today}`).order('id', { ascending: true })).then(rowsOrThrow),
    readAllPages(() => withOrgScope(client, 'lesson_instances', orgId)
      .select('id, datetime_start').eq('service_id', serviceId).eq('status', 'scheduled')
      .gte('datetime_start', now.toISOString()).order('id', { ascending: true })).then(rowsOrThrow),
    readAllPages(() => withOrgScope(client, 'waiting_list_entries', orgId)
      .select('id').eq('desired_service_id', serviceId).in('status', WAITING_STATUSES).order('id', { ascending: true })).then(rowsOrThrow),
  ]);
  const places = rowsOrThrow(await selectInChunks(
    () => withOrgScope(client, 'lesson_template_participants', orgId).select('template_id, student_id, valid_until').order('id', { ascending: true }),
    'template_id',
    templates.map((template) => template.id),
    { pageSize: 1000 },
  ));
  const students = new Set([
    ...places.filter((place) => !place.valid_until || place.valid_until >= today).map((place) => place.student_id),
    ...templates.map((template) => template.student_id),
  ].filter(Boolean));
  const starts = lessons.map((lesson) => Date.parse(lesson.datetime_start));
  return {
    weekly_lessons: templates.length,
    weekly_students: students.size,
    scheduled_lessons: lessons.length,
    last_lesson_at: starts.length > 0 ? new Date(starts.reduce((last, start) => Math.max(last, start))).toISOString() : null,
    waiting: waiting.length,
  };
}
