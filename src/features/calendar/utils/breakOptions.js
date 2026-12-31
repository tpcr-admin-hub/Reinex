export const BREAK_TYPE_OPTIONS = [
  { value: 'break', label: 'הפסקה' },
  { value: 'meeting', label: 'פגישה' },
  { value: 'unavailable', label: 'חסימה' },
  { value: 'personal', label: 'אישי' },
];

export const BREAK_DURATION_OPTIONS = [15, 30, 45, 60, 90, 120];

export function breakTypeLabel(type) {
  return BREAK_TYPE_OPTIONS.find((option) => option.value === type)?.label || 'הפסקה';
}

/** A duration that is not one of the offered ones, as the text of the free field ('' when it is offered). */
export function customDurationText(minutes) {
  return minutes && !BREAK_DURATION_OPTIONS.includes(Number(minutes)) ? String(minutes) : '';
}

/** What the office reads after saving a break that stands on lessons, or '' when it stands on none. */
export function breakOverLessonsText(saved) {
  const hours = saved?.overlapping_lesson_hours || [];
  if (hours.length === 0) return '';
  return hours.length === 1
    ? `ההפסקה נשמרה, אבל יש למדריך/ה שיעור בזמן הזה (${hours[0]}). השיעור נשאר ביומן.`
    : `ההפסקה נשמרה, אבל יש למדריך/ה ${hours.length} שיעורים בזמן הזה (${hours.join(', ')}). השיעורים נשארו ביומן.`;
}
