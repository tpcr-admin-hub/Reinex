/**
 * Why a weekly lesson that is still active creates no lessons, in words for its card: its service or
 * its instructor was disabled, and the office has to move or cancel it. Empty when it runs as usual.
 */
export function templateStopReason(template) {
  if (!template || template.is_active === false) return '';
  return [
    template.service?.is_active === false ? 'השירות הושבת' : '',
    template.instructor?.is_active === false ? 'כרטיס העובד/ת מושבת' : '',
  ].filter(Boolean).join(' • ');
}
