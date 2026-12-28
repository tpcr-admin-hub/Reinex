import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Printer, Search } from 'lucide-react';
import PageLayout from '@/components/ui/PageLayout.jsx';
import { Button } from '@/components/ui/button.jsx';
import { Input } from '@/components/ui/input.jsx';
import { cn } from '@/lib/utils';
import { useOrg } from '@/org/OrgContext.jsx';
import { visibleNavItems } from '@/components/layout/nav-items.js';
import { useSessionReportsEnabled } from '@/features/sessions/config/session-reports-permission.js';
import { CHAPTERS } from '../content.js';
import { findTopics, GUIDES_OF_ROLE, guideRole, topicsOfScreen } from '../guide-search.js';
import GuideTopic from '../components/GuideTopic.jsx';

const ROLES = [
  { value: 'manager', label: 'ניהול' },
  { value: 'office', label: 'משרד' },
  { value: 'instructor', label: 'הדרכה' },
];

/** The list of topics: for the screen the guide was opened from, then by chapter in the order of use. */
function TopicList({ chapters, here, currentId }) {
  const groups = here.length ? [{ id: 'here', title: 'על המסך שממנו הגעת', topics: here }, ...chapters] : chapters;
  if (!groups.length) return <p className="py-6 text-center text-neutral-600">לא נמצא נושא כזה. כדאי לנסות מילה אחרת.</p>;
  return (
    <div className="space-y-4">
      {groups.map((chapter) => (
        <section key={chapter.id} data-guide-chapter={chapter.id}>
          <h2 className="mb-1 text-sm font-semibold text-neutral-500">{chapter.title}</h2>
          <ul>
            {chapter.topics.map((topic) => (
              <li key={topic.id}>
                <Link
                  to={`/guide/${topic.id}`}
                  aria-current={topic.id === currentId ? 'page' : undefined}
                  className={cn(
                    'flex min-h-[44px] items-center rounded-lg px-2 py-1.5 text-neutral-900 hover:bg-neutral-100 lg:min-h-[36px]',
                    topic.id === currentId && 'bg-primary/10 font-semibold text-primary',
                  )}
                >
                  {topic.title}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export default function GuidePage() {
  const { topicId = '' } = useParams();
  const { state } = useLocation();
  const navigate = useNavigate();
  const { activeOrg } = useOrg();
  const orgRole = activeOrg?.membership?.role || '';
  const reports = useSessionReportsEnabled();
  const ownRole = guideRole(orgRole);
  const [chosenRole, setChosenRole] = useState('');
  const guides = GUIDES_OF_ROLE[ownRole];
  const role = guides.includes(chosenRole) ? chosenRole : ownRole;
  const [query, setQuery] = useState('');
  const [printing, setPrinting] = useState(false);
  const from = useRef(state?.from || '');

  const inOrder = useMemo(() => findTopics(CHAPTERS, { role, reports }), [role, reports]);
  const shown = useMemo(() => findTopics(CHAPTERS, { role, query, reports }), [role, query, reports]);
  const here = useMemo(() => (query ? [] : topicsOfScreen(inOrder, from.current)), [inOrder, query]);
  const all = inOrder.flatMap((chapter) => chapter.topics);
  const topic = CHAPTERS.flatMap((chapter) => chapter.topics)
    .find((item) => item.id === topicId && item.roles.some((reader) => guides.includes(reader))) || null;
  const place = all.findIndex((item) => item.id === topicId);
  const next = place >= 0 ? all[place + 1] : null;
  const screens = useMemo(
    () => new Set(visibleNavItems({ role: orgRole, sessionReportsEnabled: reports }).map((item) => item.to)),
    [orgRole, reports],
  );
  const canOpen = (item) => screens.has(item.screen) || screens.has(`/${String(item.screen).split('/')[1]}`);

  // The whole guide is put on the page only for the printing, and printed once its pictures are in.
  useEffect(() => {
    if (!printing) return undefined;
    let cancelled = false;
    const images = [...document.querySelectorAll('[data-guide-print] img')];
    void Promise.all(images.map((image) => image.decode().catch(() => {}))).then(() => {
      if (cancelled) return;
      window.print();
      setPrinting(false);
    });
    return () => { cancelled = true; };
  }, [printing]);

  return (
    <PageLayout
      title="מדריך למשתמש"
      actions={(
        <Button variant="outline" className="gap-2 print:hidden" disabled={printing} onClick={() => (topic ? window.print() : setPrinting(true))}>
          <Printer className="h-4 w-4" aria-hidden="true" />
          {topic ? 'הדפסת הנושא' : 'הדפסת המדריך'}
        </Button>
      )}
    >
      <div className={cn('lg:grid lg:grid-cols-[18rem_minmax(0,1fr)] lg:gap-8', printing && 'print:hidden')}>
        <nav aria-label="נושאי המדריך" className={cn('space-y-3 print:hidden lg:sticky lg:top-0 lg:max-h-[calc(100vh-10rem)] lg:self-start lg:overflow-y-auto lg:pb-4 lg:pe-2', topic && 'hidden lg:block')}>
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-500" aria-hidden="true" />
            <Input
              type="search"
              aria-label="חיפוש במדריך"
              placeholder="מה צריך לעשות?"
              className="ps-9"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && query && shown.length) navigate(`/guide/${shown[0].topics[0].id}`); }}
            />
          </div>
          {guides.length === 1 ? null : (
            <div role="group" aria-label="המדריך עבור" className="flex gap-1">
              {ROLES.filter(({ value }) => guides.includes(value)).map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={role === value}
                  onClick={() => setChosenRole(value)}
                  className={cn('min-h-[44px] flex-1 rounded-lg border px-2 text-sm lg:min-h-[36px]', role === value ? 'border-primary bg-primary/10 font-semibold text-primary' : 'border-border text-neutral-700 hover:bg-neutral-100')}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <TopicList chapters={shown} here={here} currentId={topicId} />
        </nav>

        <div className={cn('min-w-0', !topic && 'hidden lg:block')}>
          {topic ? (
            <div className="space-y-6 rounded-2xl border border-border bg-surface p-4 sm:p-6 print:border-0 print:p-0">
              <Link to="/guide" className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-primary lg:hidden print:hidden">
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
                לכל הנושאים
              </Link>
              <GuideTopic key={topic.id} topic={topic} canOpenScreen={canOpen(topic)} />
              {next ? (
                <Link to={`/guide/${next.id}`} className="flex min-h-[44px] items-center justify-end gap-1.5 border-t border-border pt-3 font-medium text-primary print:hidden">
                  הנושא הבא: {next.title}
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                </Link>
              ) : null}
            </div>
          ) : (
            <p className="rounded-2xl border border-dashed border-border p-8 text-center text-neutral-600">
              בוחרים נושא מהרשימה, או כותבים מה רוצים לעשות. הנושאים מסודרים לפי הסדר שבו משתמשים בהם.
            </p>
          )}
        </div>
      </div>

      {printing ? (
        <div data-guide-print="" aria-hidden="true" className="max-lg:sr-only lg:sr-only print:not-sr-only">
          {inOrder.map((chapter) => (
            <section key={chapter.id} className="space-y-8">
              <h2 className="mt-8 text-2xl font-bold">{chapter.title}</h2>
              {chapter.topics.map((item) => <GuideTopic key={item.id} topic={item} eager heading="h3" />)}
            </section>
          ))}
        </div>
      ) : null}
    </PageLayout>
  );
}
