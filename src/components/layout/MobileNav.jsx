import React, { useMemo, useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { Menu } from 'lucide-react';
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
const PRIMARY_KEYS = ['calendar', 'students'];

function NavItem({ to, label, icon: Icon, onClick }) {
  return (
    <NavLink
      to={to}
      onClick={onClick}
      aria-label={label}
      className={({ isActive }) =>
        cn(
          'flex min-h-[44px] flex-col items-center justify-center gap-1 px-2 py-1 text-xs font-medium',
          isActive ? 'text-primary' : 'text-neutral-500'
        )
      }
    >
      {React.createElement(Icon, { className: 'h-6 w-6', 'aria-hidden': true })}
      <span className="leading-tight">{label}</span>
    </NavLink>
  );
}

export default function MobileNav({ confirmLeave }) {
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
  const primaryItems = items.filter((item) => PRIMARY_KEYS.includes(item.key));
  const drawerItems = items.filter((item) => !PRIMARY_KEYS.includes(item.key));

  return (
    <nav
      aria-label="ניווט ראשי"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-surface px-lg pb-sm pt-xs md:hidden"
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
      <div className="mx-auto grid max-w-md grid-cols-4 items-center gap-md">
        {primaryItems.map((item) => (
          <NavItem
            key={item.key}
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
              className="flex min-h-[44px] flex-col items-center justify-center gap-1 px-2 py-1 text-xs font-medium text-neutral-500"
            >
              <Menu className="h-6 w-6" aria-hidden="true" />
              <span className="leading-tight">תפריט</span>
            </button>
          </SheetTrigger>

          <SheetContent side="bottom" className="bg-surface border-t border-border">
            <SheetHeader className="text-start">
              <SheetTitle>תפריט</SheetTitle>
            </SheetHeader>

            <div className="mt-4 space-y-2">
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
                          'flex min-h-[44px] items-center justify-between gap-sm rounded-xl px-md py-sm text-sm font-medium transition',
                          isActive ? 'bg-primary/10 text-primary' : 'text-neutral-600 hover:bg-neutral-100'
                        )
                      }
                    >
                      <div className="flex items-center gap-sm">
                        {React.createElement(NAV_ICONS[item.key], { className: 'h-5 w-5', 'aria-hidden': true })}
                        <span>{item.label}</span>
                      </div>
                    </NavLink>
                );
              })}
            </div>
          </SheetContent>
        </Sheet>
      </div>
    </nav>
  );
}
