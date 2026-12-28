import { useState } from 'react';
import { CalendarPlus, Loader2, Phone } from 'lucide-react';
import { Badge } from '@/components/ui/badge.jsx';
import { Button } from '@/components/ui/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.jsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select.jsx';
import { formatLocalDateTime } from '@/lib/local-time.js';
import { outcomeLabel } from '../utils/oneOffOffers.js';

function Candidate({ slot, candidate, person, busy, onContact, onBook, onStop }) {
  const [time, setTime] = useState(candidate.start_times[0]);
  const contact = candidate.last_contact;
  const act = (outcome) => onContact({ slot, candidate, person, time, outcome });

  return (
    <li className="space-y-2 py-3" data-offer-candidate={candidate.entry_id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="font-semibold">{person.name}</span>
        <span className="text-muted-foreground">{person.service_name}</span>
        {candidate.priority ? <Badge variant="destructive">דחוף</Badge> : null}
        {candidate.match === 'flexible' ? <Badge variant="outline">כל שעה ביום הזה</Badge> : null}
        {person.forms_status === 'approved' ? null : <Badge variant="outline">חסרים טפסים</Badge>}
        {person.phone ? (
          <a href={`tel:${person.phone}`} className="ms-auto inline-flex items-center gap-1 text-primary hover:underline">
            <Phone className="h-3.5 w-3.5" aria-hidden="true" />
            {person.contact_name ? `${person.contact_name} · ` : ''}<bdi dir="ltr">{person.phone}</bdi>
          </a>
        ) : <span className="ms-auto text-muted-foreground">אין טלפון</span>}
      </div>
      {person.notes ? <p className="text-xs text-muted-foreground">{person.notes}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {candidate.start_times.length > 1 ? (
          <Select value={time} onValueChange={setTime}>
            <SelectTrigger className="h-9 w-24" aria-label={`שעת התחלה עבור ${person.name}`}><SelectValue /></SelectTrigger>
            <SelectContent>
              {candidate.start_times.map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}
            </SelectContent>
          </Select>
        ) : null}
        <Button size="sm" disabled={busy} onClick={() => onBook({ slot, candidate, person, time })}>
          <CalendarPlus className="h-4 w-4" />
          {slot.kind === 'seat' ? 'הוספה לשיעור' : 'קביעת שיעור'}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act('no_answer')}>לא ענה</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act('not_now')}>לא מתאים הפעם</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onStop({ candidate, person })}>להפסיק להציע</Button>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-label="שומרים" /> : null}
        {contact ? (
          <span className="text-xs text-muted-foreground">
            {[outcomeLabel(contact), contact.by, formatLocalDateTime(contact.at)].filter(Boolean).join(' · ')}
          </span>
        ) : null}
      </div>
    </li>
  );
}

/** Who from the waiting list can take a free place of one instructor on one day. */
export default function OneOffOffersDialog({ open, onClose, instructorName, dateLabel, slots, people, busyEntryId, onContact, onBook, onStop }) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>הצעות למפגש מזדמן</DialogTitle>
          <DialogDescription>{instructorName} · {dateLabel}</DialogDescription>
        </DialogHeader>
        {slots.length === 0 ? <p className="py-6 text-center text-sm text-muted-foreground">אין כרגע מתאימים ביום הזה.</p> : null}
        {slots.map((slot) => (
          <section key={slot.id}>
            <h3 className="border-b pb-1 text-sm font-semibold">
              <bdi dir="ltr">{slot.start}–{slot.end}</bdi> · {slot.kind === 'seat' ? 'מקום פנוי בשיעור קיים' : 'זמן פנוי'}
            </h3>
            <ul className="divide-y">
              {slot.candidates.map((candidate) => (
                <Candidate
                  key={candidate.entry_id}
                  slot={slot}
                  candidate={candidate}
                  person={people[candidate.entry_id]}
                  busy={busyEntryId === candidate.entry_id}
                  onContact={onContact}
                  onBook={onBook}
                  onStop={onStop}
                />
              ))}
            </ul>
          </section>
        ))}
      </DialogContent>
    </Dialog>
  );
}
