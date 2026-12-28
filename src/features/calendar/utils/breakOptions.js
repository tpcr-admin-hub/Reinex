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
