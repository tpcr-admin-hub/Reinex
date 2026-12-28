import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpLeft, Lightbulb } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog.jsx';
import { cn } from '@/lib/utils';
import pictures from '../pictures.json';

function Step({ number, marked, children }) {
  return (
    <li className="flex gap-2.5">
      <span
        aria-hidden="true"
        className={cn(
          'mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-sm font-bold [print-color-adjust:exact]',
          marked ? 'bg-orange-600 text-white' : 'bg-neutral-200 text-neutral-700',
        )}
      >
        {number}
      </span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/** The picture in its real size, for a small screen: it opens on the side where the reading starts. */
function PictureWindow({ picture, onClose }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[92dvh] w-[calc(100vw-1rem)] max-w-[84rem] overflow-hidden p-0">
        <DialogTitle className="sr-only">צילום המסך</DialogTitle>
        <div dir="rtl" className="max-h-[92dvh] overflow-auto overscroll-contain p-3 pt-12">
          <img src={picture.src} width={picture.width} height={picture.height} alt="" className="mx-auto h-auto max-w-none" />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A part of a topic: what to press to get there, the picture, and the steps with the picture's numbers. */
function Part({ part, first, eager }) {
  const [open, setOpen] = useState(false);
  const picture = part.picture ? { ...pictures[part.picture], src: `${import.meta.env.BASE_URL}guide/${part.picture}.webp` } : null;
  // A picture of a whole screen needs the whole width to be read; a window stands beside its steps.
  const beside = picture && picture.width < 1000;
  return (
    <div className={cn('space-y-3', !first && 'border-t border-border pt-5')}>
      {part.before ? <p className="font-medium text-neutral-900">{part.before}</p> : null}
      <div className={cn('grid gap-4 lg:items-start', beside && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]')}>
        <ol className="space-y-2.5 text-base text-neutral-800">
          {part.steps.map((text, index) => (
            <Step key={text} number={index + 1} marked={index < (picture?.marks || 0)}>{text}</Step>
          ))}
        </ol>
        {picture ? (
          <button
            type="button"
            aria-label="הגדלת צילום המסך"
            onClick={() => setOpen(true)}
            className={cn('block w-full cursor-zoom-in break-inside-avoid', part.phone && 'mx-auto max-w-[19rem]')}
          >
            <img
              src={picture.src}
              width={picture.width}
              height={picture.height}
              loading={eager ? 'eager' : 'lazy'}
              alt={`צילום מסך: ${part.steps[0]}`}
              className={cn('mx-auto h-auto w-auto max-w-full rounded-xl border border-border shadow-sm print:max-h-[11cm]', beside && 'max-h-[80vh]')}
            />
          </button>
        ) : null}
      </div>
      {open ? <PictureWindow picture={picture} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

export default function GuideTopic({ topic, canOpenScreen, eager = false, heading = 'h2' }) {
  return (
    <article className="space-y-5" data-guide-topic={topic.id}>
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          {React.createElement(heading, { className: 'text-xl font-semibold text-neutral-900' }, topic.title)}
          {topic.intro ? <p className="mt-1 text-neutral-600">{topic.intro}</p> : null}
        </div>
        {topic.screen && canOpenScreen ? (
          <Link to={topic.screen} className="inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-3 text-sm font-medium text-primary hover:bg-neutral-100 print:hidden">
            למסך עצמו
            <ArrowUpLeft className="h-4 w-4" aria-hidden="true" />
          </Link>
        ) : null}
      </header>
      {topic.parts.map((part, index) => <Part key={part.picture || index} part={part} first={index === 0} eager={eager} />)}
      {topic.tips?.length ? (
        <aside className="break-inside-avoid rounded-xl bg-amber-50 px-4 py-3 text-amber-950" aria-label="טוב לדעת">
          <p className="mb-1 flex items-center gap-1.5 font-semibold"><Lightbulb className="h-4 w-4" aria-hidden="true" />טוב לדעת</p>
          <ul className="list-disc space-y-1 ps-5">{topic.tips.map((tip) => <li key={tip}>{tip}</li>)}</ul>
        </aside>
      ) : null}
    </article>
  );
}
