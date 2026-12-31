import { formatInstant, localTime } from '../../../lib/local-time.js';

/**
 * Format time for display (HH:MM), on the farm's clock
 */
export function formatTimeDisplay(datetimeString) {
  return localTime(datetimeString);
}

/**
 * Format date for display (Hebrew short format)
 */
export function formatDateDisplay(dateString) {
  return formatInstant(dateString, { weekday: 'long', day: 'numeric', month: 'long' });
}

/**
 * Get status icon and color for instance
 */
export function getInstanceStatusIcon(status, documentationStatus) {
  if (status === 'cancelled' || status === 'cancelled_student' || status === 'cancelled_clinic' || status === 'no_show') {
    return { icon: '❌', color: 'text-red-600', label: 'בוטל' };
  }
  
  if (status === 'completed') {
    if (documentationStatus === 'documented') {
      return { icon: '✅', color: 'text-green-600', label: 'תועד' };
    }
    return { icon: '✅', color: 'text-green-600', label: 'הושלם' };
  }
  
  if (status === 'requires_attention') {
    return { icon: '🟡', color: 'text-amber-600', label: 'דורש תשומת לב' };
  }
  
  // Default: undocumented
  return { icon: '⚫', color: 'text-gray-600', label: 'ממתין' };
}
