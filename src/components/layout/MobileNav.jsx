import React, { useMemo, useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { CircleHelp, LogOut, Megaphone, Menu, UserCog } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet.jsx';
import useKeyboardAwareBottomOffset from '@/hooks/useKeyboardAwareBottomOffset.js';
import { useOrg } from '@/org/OrgContext.jsx';
import { useSessionReportsEnabled } from '@/features/sessions/config/session-reports-permission.js';
import { NAV_ICONS } from './nav-icons.js';
import { guardedLinkClick } from './guarded-link.js';
import { visibleNavItems } from './nav-items.js';

/** The pages with a button of their own; the rest open from "תפריט". */
const PRIMARY_KEYS = ['calendar', 'students', 'financials', 'pending-reports'];
const MAX_PRIMARY = 3;
const DRAWER_ITEM = 'flex min-h-[48px] w-full items-center gap-sm rounded-xl px-sm py-xs text-sm font-medium transition';

function NavItem({ to, label, icon: Icon, onClick, tour }) {
  return (
    <NavLink
      to={to}
      onClick={onClick}
      aria-label={label}
      data-tour={tour}
      className={({ isActive }) =>
        cn(
          'flex min-h-[48px] flex-1 flex-col items-center justify-center gap-0.5 px-1 text-xs font-medium',
          isActive ? 'text-primary' : 'text-neutral-500'
        )
      }
    >
      {React.createElement(Icon, { className: 'h-6 w-6', 'aria-hidden': true })}
      <span className="leading-tight">{label}</span>
    </NavLink>
  );
}

/** The phone's bottom menu. "תפריט" also holds what the header shows on a wide screen: guide, account, updates, sign out. */
export default function MobileNav({ confirmLeave, onOpenGuide, onOpenChangelog, onSignOut }) {
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const keyboardOffset = useKeyboardAwareBottomOffset();
  const { activeOrg } = useOrg();
  const role = activeOrg?.membership?.role || '';
  const sessionReportsEnabled = useSessionReportsEnabled();
  const items = useMemo(
    () => visibleNavItems({ role, sessionReportsEnabled, phone: true }),
    [role, sessionReportsEnabled],
  );
  const primaryItems = items.filter((item) => PRIMARY_KEYS.includes(item.key)).slice(0, MAX_PRIMARY);
  const drawerItems = items.filter((item) => !primaryItems.includes(item));
  const accountActions = [
    { key: 'guide', label: 'מדריך למשתמש', icon: CircleHelp, run: onOpenGuide },
    { key: 'account', label: 'הגדרות אישיות', icon: UserCog, run: () => confirmLeave(() => navigate('/account')) },
    { key: 'updates', label: 'עדכונים', icon: Megaphone, run: onOpenChangelog },
    { key: 'sign-out', label: 'התנתקות', icon: LogOut, run: () => confirmLeave(onSignOut) },
  ];

  return (
    <nav
      aria-label="ניווט ראשי"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-surface px-sm pb-[calc(0.25rem+env(safe-area-inset-bottom))] pt-1 md:hidden print:!hidden"
      style={
        keyboardOffset > 0
          ? {
              position: 'fixed',
              transform: `translateY(-${keyboardOffset}px) translateZ(0)`,
              willChange: 'transform',
              isolation: 'isolate',
            }
          : { position: 'fixed', transform: 'translateZ(0)', willChange: 'transform', isolation: 'isolate' }
      }
    >
      <div className="mx-auto flex max-w-md items-stretch">
        {primaryItems.map((item) => (
          <NavItem
            key={item.key}
            tour={item.key}
            to={item.to}
            label={item.label}
            icon={NAV_ICONS[item.key]}
            onClick={guardedLinkClick(() => navigate(item.to), confirmLeave)}
          />
        ))}

        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger asChild>
            <button
              type="button"
              aria-label="תפריט"
              className="flex min-h-[48px] flex-1 flex-col items-center justify-center gap-0.5 px-1 text-xs font-medium text-neutral-500"
            >
              <Menu className="h-6 w-6" aria-hidden="true" />
              <span className="leading-tight">תפריט</span>
            </button>
          </SheetTrigger>

          <SheetContent side="bottom" className="bg-surface border-t border-border">
            <SheetHeader className="text-start">
              <SheetTitle>תפריט</SheetTitle>
            </SheetHeader>

            <div className="grid grid-cols-2 gap-1">
              {drawerItems.map((item) => {
                return (
                    <NavLink
                      key={item.key}
                      to={item.to}
                      onClick={(event) => {
                        setMenuOpen(false);
                        guardedLinkClick(() => navigate(item.to), confirmLeave)(event);
                      }}
                      className={({ isActive }) =>
                        cn(
                          DRAWER_ITEM,
                          isActive ? 'bg-primary/10 text-primary' : 'text-neutral-600 hover:bg-neutral-100'
                        )
                      }
                    >
                      {React.createElement(NAV_ICONS[item.key], { className: 'h-5 w-5 shrink-0', 'aria-hidden': true })}
                      <span>{item.label}</span>
                    </NavLink>
                );
              })}
            </div>
            <div className="grid grid-cols-2 gap-1 border-t border-border pt-2">
              {accountActions.map(({ key, label, icon, run }) => (
                <button
                  key={key}
                  type="button"
                  className={cn(DRAWER_ITEM, 'text-neutral-600 hover:bg-neutral-100')}
                  onClick={() => { setMenuOpen(false); run(); }}
                >
                  {React.createElement(icon, { className: 'h-5 w-5 shrink-0', 'aria-hidden': true })}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </SheetContent>
        </Sheet>
      </div>
    </nav>
  );
}
