import React, { useMemo, useState } from 'react';
import { NavLink, useLocation, useNavigate, matchPath } from 'react-router-dom';
import { PanelRightClose, Pin, PinOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useOrg } from '@/org/OrgContext.jsx';
import { useSessionReportsEnabled } from '@/features/sessions/config/session-reports-permission.js';
import { NAV_ICONS } from './nav-icons.js';
import { guardedLinkClick } from './guarded-link.js';
import { visibleNavItems } from './nav-items.js';

const PINNED_KEY = 'app:sidebarPinned';

// Open with its words on a wide screen, until the user chooses. A browser that blocks storage only
// forgets the choice.
function readPinned() {
  let stored = null;
  try { stored = window.localStorage.getItem(PINNED_KEY); } catch { /* no choice kept */ }
  return stored === null ? window.matchMedia('(min-width: 1280px)').matches : stored === 'true';
}

function writeFlag(key, value) {
  try { window.localStorage.setItem(key, String(value)); } catch { /* not kept */ }
}

function isStudentsRoute(pathname) {
  return Boolean(matchPath('/students-list/*', pathname) || matchPath('/students/:id', pathname));
}

export default function Sidebar({ hidden = false, onToggleHidden, confirmLeave }) {
  const navigate = useNavigate();
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(readPinned);
  const expanded = pinned || hovered;
  const location = useLocation();
  const { activeOrg } = useOrg();
  const role = activeOrg?.membership?.role || '';
  const sessionReportsEnabled = useSessionReportsEnabled();
  const items = useMemo(() => visibleNavItems({ role, sessionReportsEnabled }), [role, sessionReportsEnabled]);

  if (hidden) {
    return null;
  }

  return (
    <aside
      className={cn(
        'hidden md:flex md:h-screen md:flex-col md:border-s md:border-border md:bg-surface print:!hidden',
        'transition-[width] duration-200 ease-out',
        expanded ? 'md:w-64' : 'md:w-16'
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <nav className="flex flex-1 flex-col gap-1 p-sm" aria-label="ניווט ראשי">
        {items.map((item) => {
          const Icon = NAV_ICONS[item.key];
          return (
            <NavLink
              key={item.key}
              to={item.to}
              onClick={guardedLinkClick(() => navigate(item.to), confirmLeave)}
              aria-label={item.label}
              data-tour={item.key}
              className={({ isActive }) => {
                const active =
                  isActive || (item.key === 'students' && isStudentsRoute(location.pathname));
                return cn(
                  'flex items-center rounded-xl px-sm py-sm text-sm font-medium transition',
                  expanded ? 'justify-start' : 'justify-center',
                  active ? 'bg-primary/10 text-primary' : 'text-neutral-600 hover:bg-neutral-100'
                );
              }}
            >
              <div className={cn('flex items-center gap-sm', expanded ? '' : 'justify-center')}>
                <Icon className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
                {expanded ? <span className="whitespace-nowrap">{item.label}</span> : null}
              </div>
            </NavLink>
          );
        })}
      </nav>

      <div className="border-t border-border p-sm">
        <Button
          type="button"
          variant="ghost"
          className={cn('w-full justify-center', expanded ? 'gap-sm' : '')}
          onClick={() => { writeFlag(PINNED_KEY, !pinned); setPinned(!pinned); }}
          aria-label={pinned ? 'צמצום התפריט' : 'השארת התפריט פתוח'}
        >
          {pinned ? <PinOff className="h-4 w-4" aria-hidden="true" /> : <Pin className="h-4 w-4" aria-hidden="true" />}
          {expanded ? <span className="whitespace-nowrap">{pinned ? 'צמצום' : 'להשאיר פתוח'}</span> : null}
        </Button>

        <Button
          type="button"
          variant="ghost"
          className={cn('mt-xs w-full justify-center', expanded ? 'gap-sm' : '')}
          onClick={() => onToggleHidden?.()}
          aria-label="הסתרת סרגל הצד"
        >
          <PanelRightClose className="h-4 w-4" aria-hidden="true" />
          {expanded ? <span className="whitespace-nowrap">הסתרה</span> : null}
        </Button>
      </div>
    </aside>
  );
}
