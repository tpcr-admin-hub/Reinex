import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarPlus2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useOrg } from '@/org/OrgContext.jsx';
import { authenticatedFetch } from '@/lib/api-client.js';
import { extractSupportCode, resolveApiErrorMessage, resolveUserErrorMessage } from '@/lib/error-support.js';
import { todayKey } from '@/lib/local-time.js';
import { listOneOffPlaces, oneOffBlockedReason, oneOffRange } from '@/features/waiting-list/lib/one-off-places.js';

const TABS = [
  { value: 'regular', label: 'שיעור קבוע' },
  { value: 'one_off', label: 'מפגש מזדמן' },
];

function regularErrorText(code) {
  if (extractSupportCode(code)) {
    return code;
  }
  switch (String(code || '').trim()) {
    case 'waiting_list_entry_not_found':
      return 'רשומת ההמתנה כבר אינה זמינה. אפשר לרענן את התור ולבחור רשומה אחרת.';
    case 'failed_to_load_instructors':
    case 'failed_to_load_instructor_capabilities':
    case 'failed_to_load_instructor_profiles':
    case 'failed_to_load_lesson_templates':
    case 'failed_to_load_waiting_list_entry':
      return 'לא הצלחנו לחשב הצעות שיבוץ כרגע. אפשר לנסות שוב בעוד כמה רגעים.';
    default:
      return 'טעינת הצעות השיבוץ נכשלה. אפשר לנסות שוב.';
  }
}

function regularBlockedText(code) {
  switch (String(code || '').trim()) {
    case 'service_inactive':
      return 'השירות המבוקש הושבת, ולכן אין הצעות שיבוץ. אפשר לבחור שירות אחר בפנייה, או להפעיל את השירות.';
    case 'missing_service_availability':
      return 'לא נמצאה זמינות שירות מוגדרת עבור המדריכים/ות שיכולים לספק את השירות הזה.';
    case 'missing_service_capability':
      return 'כרגע אין מדריך/ה עם יכולת שירות פעילה עבור השירות המבוקש.';
    case 'no_matching_slots':
      return 'כרגע אין מקום פנוי בשיעור קבוע או שעה פנויה שמתאימים לרשומה.';
    default:
      return 'לא נמצאו כרגע הצעות מתאימות.';
  }
}

function Notice({ children }) {
  return <div className="rounded-xl border border-dashed border-border p-6 text-sm text-muted-foreground">{children}</div>;
}

function LoadError({ children }) {
  return <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">{children}</div>;
}

/** One place: who, when, whether it opens a new lesson or joins one, and the button that does it. */
function PlaceCard({ joins, seatsLabel, instructorName, when, note, children }) {
  return (
    <div className="space-y-3 rounded-2xl border border-border/70 bg-background p-4" data-placement={joins ? 'join' : 'new'}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="font-medium text-foreground">{instructorName || 'ללא מדריך/ה'}</div>
          <div className="text-sm text-muted-foreground">{when}</div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Badge variant={joins ? 'default' : 'secondary'}>{joins ? 'הצטרפות לשיעור קיים' : 'פתיחת שיעור חדש'}</Badge>
          {seatsLabel ? <span className="text-xs text-muted-foreground">{seatsLabel}</span> : null}
        </div>
      </div>
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      {children}
    </div>
  );
}

const PLACES_AT_FIRST = 12;

/** The first places, and the rest on request: a client with no preferred days fits dozens. */
function PlaceList({ items, render }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, PLACES_AT_FIRST);
  const rest = items.length - shown.length;
  return (
    <>
      {shown.map(render)}
      {rest > 0 ? (
        <Button type="button" variant="outline" className="w-full" onClick={() => setAll(true)}>
          {rest === 1 ? 'הצגת הצעה נוספת' : `הצגת עוד ${rest} הצעות`}
        </Button>
      ) : null}
    </>
  );
}

/** `load` runs again when `loadKey` changes; an answer for an earlier key is dropped. */
function useLoaded(loadKey, load) {
  const [state, setState] = useState({ key: null, data: null, error: null });
  useEffect(() => {
    if (!loadKey) return undefined;
    let current = true;
    load().then(
      (data) => { if (current) setState({ key: loadKey, data, error: null }); },
      (error) => { if (current) setState({ key: loadKey, data: null, error }); },
    );
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadKey names everything load reads
  }, [loadKey]);
  return state.key === loadKey ? state : { data: null, error: null };
}

/** What the suggestions of an entry depend on. */
const entryKey = (orgId, entry) => JSON.stringify([
  orgId, entry.id, entry.status, entry.desired_service_id, entry.preferred_days, entry.preferred_times,
  entry.one_off_days, entry.one_off_times, entry.accepts_one_off,
]);

function RegularPlaces({ entry, onOpen, onFixAvailability }) {
  const { activeOrgId } = useOrg();
  const { data, error } = useLoaded(entryKey(activeOrgId, entry), () => authenticatedFetch('waiting-list-suggestions', {
    params: { org_id: activeOrgId, entry_id: entry.id },
  }));
  if (error) return <LoadError>{regularErrorText(resolveApiErrorMessage(error))}</LoadError>;
  if (!data) return <div role="status" className="text-sm text-muted-foreground">מחפשים הצעות שיבוץ...</div>;

  const suggestions = data.suggestions || [];
  const fixTargets = data.fix_availability_targets || [];
  if (suggestions.length > 0) {
    return <PlaceList items={suggestions} render={(suggestion) => {
      const joins = suggestion.mode === 'capacity';
      return (
        <PlaceCard
          key={[suggestion.mode, suggestion.instructor_id, suggestion.day_of_week, suggestion.time_of_day, suggestion.duration_minutes].join('|')}
          joins={joins}
          seatsLabel={joins ? `${suggestion.current_students}/${suggestion.capacity} תלמידים` : ''}
          instructorName={suggestion.instructor_name}
          when={`${suggestion.day_label} · ${suggestion.time_of_day} · ${suggestion.duration_minutes} דק׳`}
          note={suggestion.match_reason}
        >
          <Button type="button" className="w-full gap-2" onClick={() => onOpen(suggestion)}>
            <CalendarPlus2 className="h-4 w-4" />
            {joins ? 'צירוף לשיעור הקבוע' : 'פתיחת שיעור קבוע חדש'}
          </Button>
        </PlaceCard>
      );
    }} />;
  }
  return (
    <Notice>
      <p>{regularBlockedText(data.blocking_reason)}</p>
      {fixTargets.length > 0 ? (
        <div className="mt-3 space-y-2">
          <div className="text-xs font-medium text-foreground">מדריכים/ות שדורשים השלמת זמינות לשירות:</div>
          {fixTargets.map((target) => {
            const missingService = target.fix_type === 'missing_service_capability';
            return (
              <div
                key={`${target.instructor_id}-${target.service_id}`}
                className="flex flex-col gap-2 rounded-xl border border-border/70 bg-background p-3 md:flex-row md:items-center md:justify-between"
              >
                <div>
                  <span className="font-medium text-foreground">{target.instructor_name || 'מדריך/ה'}</span>
                  {missingService ? ' עדיין ללא יכולת שירות וזמינות עבור השירות הזה.' : ' עדיין ללא חלונות זמינות לשירות הזה.'}
                </div>
                <Button type="button" variant="outline" className="gap-2" onClick={() => onFixAvailability(target)}>
                  <CalendarPlus2 className="h-4 w-4" />
                  {missingService ? 'הגדרת שירות וזמינות' : 'עדכון זמינות'}
                </Button>
              </div>
            );
          })}
        </div>
      ) : null}
    </Notice>
  );
}

function OneOffPlaces({ entry }) {
  const { activeOrgId } = useOrg();
  const blocked = oneOffBlockedReason(entry);
  const { data, error } = useLoaded(blocked ? null : entryKey(activeOrgId, entry), () => authenticatedFetch('one-off-offers', {
    params: { org_id: activeOrgId, entry_id: entry.id, ...oneOffRange(todayKey()) },
  }));
  if (blocked) return <Notice>{blocked}</Notice>;
  if (error) return <LoadError>{resolveUserErrorMessage(error, 'טעינת ההצעות למפגש מזדמן נכשלה.')}</LoadError>;
  if (!data) return <div role="status" className="text-sm text-muted-foreground">מחפשים מקומות פנויים ביומן...</div>;

  const places = listOneOffPlaces(data);
  if (places.length === 0) return <Notice>אין מקום פנוי מתאים ביומן בשבועיים הקרובים.</Notice>;
  return <PlaceList items={places} render={(place) => (
    <PlaceCard
      key={place.key}
      joins={place.joins}
      seatsLabel={place.joins ? (place.seats === 1 ? 'מקום אחד פנוי' : `${place.seats} מקומות פנויים`) : ''}
      instructorName={place.instructorName}
      when={place.when}
      note={place.declined ? 'סומן "לא מתאים הפעם".' : ''}
    >
      <Button asChild className="w-full gap-2">
        <Link to={place.to}>
          <CalendarPlus2 className="h-4 w-4" />
          פתיחת ההצעה ביומן
        </Link>
      </Button>
    </PlaceCard>
  )} />;
}

/**
 * Where a waiting list entry can be placed: a regular place in the weekly lessons, or a single lesson in
 * the calendar of the next two weeks. Opens on what the entry asks for.
 */
export default function PlacementSuggestions({ entry, onOpenRegular, onFixAvailability }) {
  const entryId = entry?.id || '';
  const wantsRegular = entry?.seeks_regular_slot !== false;
  const [tab, setTab] = useState('regular');
  useEffect(() => { setTab(wantsRegular ? 'regular' : 'one_off'); }, [entryId, wantsRegular]);

  const status = String(entry?.status || '').toLowerCase();
  let content;
  if (!entry) content = <Notice>בחרו רשומה מהתור כדי לראות הצעות שיבוץ.</Notice>;
  else if (status === 'pending_form') content = <Notice>הצעות שיבוץ יהיו זמינות לאחר מילוי טופס רשימת ההמתנה.</Notice>;
  else if (tab === 'one_off') {
    content = ['new', 'open', 'matched'].includes(status)
      ? <OneOffPlaces key={entry.id} entry={entry} />
      : <Notice>הרשומה סגורה, ולכן אין לה הצעות.</Notice>;
  } else if (!wantsRegular) content = <Notice>הרשומה מבקשת מפגשים מזדמנים בלבד, בלי מקום קבוע.</Notice>;
  else if (!['new', 'open'].includes(status)) content = <Notice>הצעות לשיעור קבוע מוצגות רק לרשומות חדשות או פתוחות.</Notice>;
  else content = <RegularPlaces key={entry.id} entry={entry} onOpen={onOpenRegular} onFixAvailability={onFixAvailability} />;

  return (
    <Card className="xl:min-h-[70vh]" data-testid="placement-suggestions">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">הצעות שיבוץ</CardTitle>
          <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-muted p-1">
            {TABS.map((option) => (
              <Button
                key={option.value}
                type="button"
                size="sm"
                variant={tab === option.value ? 'default' : 'ghost'}
                className="h-8 rounded-full px-3 text-xs"
                aria-pressed={tab === option.value}
                onClick={() => setTab(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">{content}</CardContent>
    </Card>
  );
}
