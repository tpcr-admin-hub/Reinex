import {
  Calendar,
  ClipboardList,
  Coins,
  FileEdit,
  FileText,
  FolderInput,
  ListChecks,
  Settings,
  UserCog,
  UserRound,
  Users,
} from 'lucide-react';

/** The icon of each menu item, by its key in nav-items.js. */
export const NAV_ICONS = {
  calendar: Calendar,
  students: Users,
  'one-time-customers': UserRound,
  'waiting-list': ClipboardList,
  employees: UserCog,
  services: ListChecks,
  financials: Coins,
  forms: FileText,
  'pending-reports': FileEdit,
  import: FolderInput,
  settings: Settings,
};
