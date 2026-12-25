import { isAdminOrOffice, isAdminRole } from '../../features/students/utils/endpoints.js';

/**
 * The main menu, one list for the side menu and the phone's menu. `access` names who the server lets
 * use the page: a page that would only answer "no permission" is not offered.
 */
export const NAV_ITEMS = [
  { key: 'calendar', label: 'יומן', to: '/calendar' },
  { key: 'students', label: 'תלמידים', to: '/students-list' },
  { key: 'one-time-customers', label: 'לקוחות חד-פעמיים', to: '/one-time-customers', access: 'office' },
  { key: 'waiting-list', label: 'רשימת המתנה', to: '/waiting-list', access: 'office' },
  { key: 'employees', label: 'עובדים', to: '/employees' },
  { key: 'services', label: 'שירותים', to: '/services', access: 'admin' },
  { key: 'financials', label: 'כספים', to: '/financials', access: 'office' },
  { key: 'forms', label: 'טפסים', to: '/forms', access: 'office' },
  { key: 'pending-reports', label: 'דיווחים ממתינים', to: '/pending-reports', sessionReportsOnly: true },
  { key: 'import', label: 'ייבוא נתונים', to: '/import-workspaces', access: 'admin', desktopOnly: true },
  { key: 'settings', label: 'הגדרות', to: '/Settings' },
];

export function visibleNavItems({ role, sessionReportsEnabled, phone = false }) {
  const allowed = { admin: isAdminRole(role), office: isAdminOrOffice(role) };
  return NAV_ITEMS.filter((item) => (
    (!item.access || allowed[item.access])
    && (!item.sessionReportsOnly || sessionReportsEnabled)
    && !(phone && item.desktopOnly)
  ));
}
