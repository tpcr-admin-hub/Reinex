import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CHAPTERS } from './content.js';
import { findTopics, GUIDES_OF_ROLE, guideRole, topicsOfScreen } from './guide-search.js';

const PICTURES = JSON.parse(fs.readFileSync(new URL('./pictures.json', import.meta.url), 'utf8'));
const FILES = new URL('../../../public/guide/', import.meta.url);
const topics = CHAPTERS.flatMap((chapter) => chapter.topics);
const parts = topics.flatMap((topic) => topic.parts.map((part) => ({ topic: topic.id, ...part })));
const found = (query, role) => findTopics(CHAPTERS, { query, role }).flatMap((chapter) => chapter.topics.map((topic) => topic.id));

test('every picture of the guide exists, is listed with its size, and is used', () => {
  const used = parts.map((part) => part.picture).filter(Boolean).sort();
  const files = fs.readdirSync(FILES).map((name) => name.replace('.webp', '')).sort();
  assert.deepEqual(used, files);
  assert.deepEqual(Object.keys(PICTURES).sort(), files);
});

test('every number on a picture has a step that explains it', () => {
  for (const part of parts.filter((item) => item.picture)) {
    assert.ok(part.steps.length >= PICTURES[part.picture].marks, `${part.topic}: ${part.picture}`);
  }
});

test('topics have one address each, a role, and a screen that the app has', () => {
  assert.equal(new Set(topics.map((topic) => topic.id)).size, topics.length);
  const routes = fs.readFileSync(new URL('../../main.jsx', import.meta.url), 'utf8');
  for (const topic of topics) {
    assert.ok(topic.roles.length > 0, topic.id);
    if (topic.screen) assert.ok(routes.includes(`path="${topic.screen}"`), topic.id);
  }
});

test('the roles read only what they can do', () => {
  assert.equal(guideRole('owner'), 'manager');
  assert.equal(guideRole('office'), 'office');
  assert.equal(guideRole('member'), 'instructor');
  const instructor = findTopics(CHAPTERS, { role: 'instructor' }).flatMap((chapter) => chapter.topics.map((topic) => topic.id));
  for (const id of ['phone-day', 'session-report', 'join']) assert.ok(instructor.includes(id), id);
  for (const id of ['payment', 'template', 'services', 'payroll']) assert.ok(!instructor.includes(id), id);
  assert.deepEqual(GUIDES_OF_ROLE, { manager: ['manager', 'office', 'instructor'], office: ['office', 'instructor'], instructor: ['instructor'] });
  const withoutReports = findTopics(CHAPTERS, { role: 'instructor', reports: false }).flatMap((chapter) => chapter.topics.map((topic) => topic.id));
  assert.ok(!withoutReports.includes('session-report'));
});

test('people find a topic in their own words', () => {
  const questions = {
    'תשלום כפול': 'payment-undo',
    'איך מבטלים שיעור': 'lesson-cancel',
    'ילד חולה': 'absence',
    'העלאת מחיר': 'price-change',
    'הנחה לאח': 'special-price',
    'חורים ביומן': 'free-hours',
    'הזמנת מדריך': 'employee-new',
    'אלרגיה': 'safety-note',
    'טופס 17': 'approval',
    'רואה חשבון': 'payroll',
    'שכחתי סיסמה': 'sign-in',
    'מי חייב כסף': 'balances',
    'הפסיק להגיע': 'leave',
    'שיעור קבוע': 'template',
    'אקסל לקופה': 'fund-month',
    'שליחת הצהרת בריאות': 'form-send',
    // What people who did not know the system typed (26.12.2026).
    'מדריכה חדשה': 'employee-new',
    'קיבלתי מישהי חדשה לצוות': 'employee-new',
    'הבריז ולא הגיע, לגבות כסף': 'billing-rules',
    'חייבים למלא שאלון': 'required-form',
    'ילדה עוזבת את החווה': 'leave',
    'תלמידה עוזבת': 'leave',
    'לשלוח חשבון למאוחדת': 'fund-month',
    'הורה שילם לי במזומן': 'payment',
    'להעלות מחירים': 'price-change',
  };
  for (const [question, id] of Object.entries(questions)) {
    assert.ok(found(question, 'manager').slice(0, 3).includes(id), `"${question}" finds ${found(question, 'manager').slice(0, 5).join(', ') || 'nothing'}, not ${id}`);
  }
  const instructor = {
    'בעיה רפואית': 'student-details', 'אלרגיה': 'student-details', 'תרופות': 'student-details', 'יש אלרגיה': 'student-details',
    'איך מוסיפים תלמיד ליומן': 'through-office', 'לקבוע שיעור': 'through-office', 'יום אחר': 'phone-day', 'מה יש לי היום': 'phone-day',
    'להתקשר לאמא': 'phone-day', 'סימנתי בטעות': 'phone-day', 'מה עשינו בשיעור': 'session-report', 'אין אינטרנט': 'help',
  };
  for (const [question, id] of Object.entries(instructor)) {
    assert.equal(found(question, 'instructor')[0], id, `"${question}" finds ${found(question, 'instructor').join(', ') || 'nothing'}, not ${id}`);
  }
  assert.deepEqual(found('קקטוס', 'manager'), []);
});

test('the guide opens on the screen it was opened from', () => {
  const ids = (path) => topicsOfScreen(CHAPTERS, path).map((topic) => topic.id);
  assert.ok(ids('/services').includes('services'));
  assert.ok(ids('/students/123/financial').includes('payment'));
  assert.ok(ids('/calendar/templates').includes('template'));
  assert.ok(!ids('/calendar/templates').includes('lesson-new'));
  assert.ok(ids('/one-time-customers/123/overview').includes('one-time'));
  assert.deepEqual(ids('/account'), []);
});
