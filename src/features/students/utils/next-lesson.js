const CANCELLED = /^cancelled/;

/** The student's next lesson: the first one still ahead that neither the lesson nor the student's own place in it was cancelled. */
export function findNextLesson(instances, studentId, now = new Date()) {
  return (Array.isArray(instances) ? instances : [])
    .filter((item) => {
      if (!(new Date(item?.datetime_start) > now) || CANCELLED.test(item?.status || '')) return false;
      const own = (item.participants || []).find((row) => row?.student_id === studentId);
      return !CANCELLED.test(own?.participant_status || '');
    })
    .sort((a, b) => new Date(a.datetime_start) - new Date(b.datetime_start))[0] || null;
}
