// Tests for the display helpers behind the lesson dialog's roster status pills and the one-line
// confirm strip (src/features/calendar/utils/lessonDialogModel.js, session-modal redesign Phase 3).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  PARTICIPANT_STATUS_DISPLAY,
  formatAgorotCompact,
  getParticipantCardHref,
  getParticipantStatusDisplay,
  summarizePreviewImpacts,
} from '../src/features/calendar/utils/lessonDialogModel.js';

describe('getParticipantCardHref', () => {
  it('builds hash-router links so a new tab opens the profile, not the site root', () => {
    assert.equal(getParticipantCardHref({ student_id: 's-1', client_profile_id: 'c-1' }), '#/students/s-1');
    assert.equal(getParticipantCardHref({ student_id: null, client_profile_id: 'c-1' }), '#/one-time-customers/c-1');
    assert.equal(getParticipantCardHref({}), null);
    assert.equal(getParticipantCardHref(null), null);
  });
});

// Keep only the number (Intl adds bidi marks and the currency symbol around it).
const numberPart = (value) => value.replace(/[^\d.,]/g, '');

describe('getParticipantStatusDisplay', () => {
  it('maps participant statuses to a Hebrew label and a tone', () => {
    assert.deepEqual(getParticipantStatusDisplay('attended'), { label: 'נכח/ה', tone: 'ok' });
    assert.deepEqual(getParticipantStatusDisplay('no_show'), { label: 'לא הגיע/ה', tone: 'bad' });
    assert.deepEqual(getParticipantStatusDisplay(' Scheduled '), { label: 'מתוכנן', tone: 'neutral' });
    assert.deepEqual(getParticipantStatusDisplay('cancelled_clinic'), { label: 'ביטול ע"י המכון', tone: 'neutral' });
  });

  it('uses straight quotes in every label', () => {
    for (const { label } of Object.values(PARTICIPANT_STATUS_DISPLAY)) {
      assert.doesNotMatch(label, /[„”“]/);
    }
  });

  it('falls back to a neutral unknown label', () => {
    assert.deepEqual(getParticipantStatusDisplay('mystery'), { label: 'לא ידוע', tone: 'neutral' });
    assert.deepEqual(getParticipantStatusDisplay(null), { label: 'לא ידוע', tone: 'neutral' });
  });
});

describe('formatAgorotCompact', () => {
  it('formats agorot as unsigned shekels', () => {
    assert.match(formatAgorotCompact(15000), /₪/);
    assert.equal(numberPart(formatAgorotCompact(15000)), '150');
    assert.equal(numberPart(formatAgorotCompact(15050)), '150.5');
    assert.equal(formatAgorotCompact(-15050), formatAgorotCompact(15050));
    assert.equal(numberPart(formatAgorotCompact(null)), '0');
  });
});

describe('summarizePreviewImpacts', () => {
  const outcome = (fields = {}) => ({
    charge: { before: 12000, after: 12000, blocked: null, already_counted: true },
    pay: { before: 8000, after: 8000, missing_rate: false },
    fund: null,
    quota: null,
    ...fields,
  });
  const values = (summary) => Object.fromEntries(summary.segments.map((segment) => [segment.key, segment.value]));

  it('shows the charge and the pay also when the mark changes neither, and says why', () => {
    const summary = summarizePreviewImpacts({ impacts: [{ type: 'participant_status', message: 'הסטטוס ישתנה' }], outcome: outcome() });
    assert.deepEqual(summary.segments.map((segment) => segment.label), ['חיוב הלקוח', 'שכר על השיעור']);
    assert.equal(numberPart(values(summary).billing), '120');
    assert.equal(numberPart(values(summary).payroll), '80');
    assert.deepEqual(summary.details.map((detail) => detail.type), ['already_counted'], 'the status line is not repeated');
    assert.deepEqual(summary.warnings, []);
  });

  it('shows the fund: the copay, the claim and the quota', () => {
    const summary = summarizePreviewImpacts({
      outcome: outcome({
        charge: { before: 2000, after: 2000, blocked: null },
        fund: { name: 'כללית', claim: 13000 },
        quota: { takes_lesson: true, exhausted: false, used: 5, total: 12 },
      }),
    });
    assert.equal(numberPart(values(summary).billing), '20');
    assert.equal(summary.segments[2].label, 'תביעה לכללית');
    assert.equal(numberPart(values(summary).hmo), '130');
    assert.equal(values(summary).quota, 'יורד שיעור 1, נוצלו 5 מתוך 12');

    const quota = (fields) => values(summarizePreviewImpacts({ outcome: outcome({ quota: { takes_lesson: false, exhausted: false, used: 4, total: 12, ...fields } }) })).quota;
    assert.equal(quota({}), 'לא יורד שיעור, נוצלו 4 מתוך 12');
    assert.equal(quota({ exhausted: true, used: 12 }), 'נוצלה כולה, 12 מתוך 12');
  });

  it('shows the amount before only when an amount that counted changes', () => {
    const amounts = (before, after) => values(summarizePreviewImpacts({
      outcome: outcome({ charge: { before, after, blocked: null }, pay: { before, after, missing_rate: false } }),
    }));
    assert.match(amounts(10000, 6000).billing, /100.*←.*60/);
    assert.match(amounts(10000, 0).billing, /^ללא חיוב \(לפני כן .*100/);
    assert.match(amounts(10000, 0).payroll, /^ללא שכר \(לפני כן .*100/);
    assert.equal(numberPart(amounts(0, 6000).billing), '60');
    assert.equal(amounts(0, 0).billing, 'ללא חיוב');
  });

  it('names what cannot be computed, with the warning of the server or a Hebrew fallback', () => {
    const summary = summarizePreviewImpacts({
      impacts: [{ type: 'billing_blocked' }],
      outcome: outcome({
        charge: { before: 0, after: 0, blocked: 'missing_service_price' },
        pay: { before: 0, after: 0, missing_rate: true },
      }),
    });
    assert.deepEqual(values(summary), { billing: 'דורש בדיקה', payroll: 'לא הוגדר תעריף' });
    assert.deepEqual(summary.warnings, ['החיוב דורש בדיקה לפני שיתבצע.']);
  });

  it('shows nothing without a preview', () => {
    for (const preview of [null, {}, { impacts: 'bad' }]) {
      assert.deepEqual(summarizePreviewImpacts(preview), { segments: [], warnings: [], details: [] });
    }
  });
});
