import { useCallback } from 'react';
import { useOrg } from '@/org/OrgContext';
import { authenticatedFetch } from '@/lib/api-client.js';
import { useCalendarRows } from './useCalendar.js';

/**
 * Hook for fetching all break templates for the org (Template Manager grid view)
 * @param {{ showInactive?: boolean, instructorId?: string }} options
 */
export function useInstructorBreakTemplates({ showInactive = false, instructorId = null } = {}) {
  const { activeOrgId } = useOrg();

  const load = useCallback(() => authenticatedFetch('instructor-break-templates', {
    params: {
      org_id: activeOrgId,
      ...(showInactive ? { show_inactive: 'true' } : {}),
      ...(instructorId ? { instructor_employee_id: instructorId } : {}),
    },
  }), [activeOrgId, showInactive, instructorId]);

  const { rows, ...status } = useCalendarRows({
    loadKey: activeOrgId ? `${activeOrgId}:${showInactive}:${instructorId || ''}` : null,
    load,
    fallback: 'טעינת ההפסקות הקבועות נכשלה.',
  });
  return { breakTemplates: rows, ...status };
}
