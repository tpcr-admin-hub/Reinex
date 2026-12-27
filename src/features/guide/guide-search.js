import { isAdminOrOffice, isAdminRole } from '../students/utils/endpoints.js';
import { findWithLayoutFix } from '../../lib/keyboard-layout.js';

const PUNCTUATION = /["'”“״׳.,:;?!()/\\-]/g;
const LAST_LETTERS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
const normalize = (text) => String(text || '').replace(PUNCTUATION, ' ').replace(/[ךםןףץ]/g, (letter) => LAST_LETTERS[letter]).replace(/\s+/g, ' ').trim().toLowerCase();

/** How the guide names the role of a member of the organisation. */
export function guideRole(role) {
  if (isAdminRole(role)) return 'manager';
  return isAdminOrOffice(role) ? 'office' : 'instructor';
}

/** Whose guides a role reads: its own and those of the roles it manages, its own first. */
export const GUIDES_OF_ROLE = {
  manager: ['manager', 'office', 'instructor'],
  office: ['office', 'instructor'],
  instructor: ['instructor'],
};

// "איך מבטלים שיעור" looks for "מבטלים שיעור".
const QUESTION_WORDS = new Set(normalize('איך עושים אני רוצה צריך צריכה אפשר של את על לא יש אין מה מי לי שלי כל עם גם זה אם מתי איפה למה אחרי כמו').split(' '));
const PREFIXES = 'הבלשכומ';

/** A word, and the word without a letter that is attached to its start ("לתשלום", "הקופה"). */
const forms = (word) => (word.length > 3 && PREFIXES.includes(word[0]) ? [word, word.slice(1)] : [word]);

/**
 * Whether a word of the text begins with the word that was typed (so "יש" is not found in "אישור"), or
 * the typed word is the text's word with an ending of up to three letters ("מדריכה", "תלמידים").
 */
const matches = (written, typed) => written.startsWith(typed) || (written.length > 2 && typed.length <= written.length + 3 && typed.startsWith(written));

function holds(text, word) {
  const asked = forms(word);
  return text.split(' ').some((candidate) => forms(candidate).some((written) => asked.some((typed) => matches(written, typed))));
}

function topicScore(topic, words) {
  const title = normalize(topic.title);
  const also = normalize(topic.words);
  const rest = normalize([topic.intro, ...(topic.tips || []), ...topic.parts.flatMap((part) => [part.before, ...part.steps])].join(' '));
  let score = 0;
  let matched = 0;
  for (const word of words) {
    const value = holds(title, word) ? 5 : holds(also, word) ? 3 : holds(rest, word) ? 1 : 0;
    score += value;
    if (value) matched += 1;
  }
  return { score, matched };
}

/**
 * The chapters with the topics that a role can do, or, when something is searched, one list of the
 * topics that hold the most words of it, the best first.
 */
export function findTopics(chapters, { role = '', query = '', reports = true } = {}) {
  const fits = (topic) => (!role || topic.roles.includes(role)) && (reports || !topic.reports);
  const kept = chapters.map((chapter) => ({ ...chapter, topics: chapter.topics.filter(fits) })).filter((chapter) => chapter.topics.length);
  if (!normalize(query)) return kept;
  const found = findWithLayoutFix(query, (text) => {
    const typed = normalize(text).split(' ').filter(Boolean);
    const asked = typed.filter((word) => !QUESTION_WORDS.has(word));
    const words = asked.length ? asked : typed;
    return kept.flatMap((chapter) => chapter.topics)
      .map((topic) => ({ topic, ...topicScore(topic, words) }))
      .sort((a, b) => b.matched - a.matched || b.score - a.score)
      .filter((item, index, all) => item.matched > 0 && item.matched === all[0].matched)
      .map((item) => item.topic);
  });
  return found.length ? [{ id: 'found', title: 'תוצאות החיפוש', topics: found }] : [];
}

/** The topics of the screen from which the guide was opened. */
export function topicsOfScreen(chapters, path) {
  const screen = String(path || '').toLowerCase().replace(/^\/students\/.*/, '/students-list');
  if (!screen) return [];
  const all = chapters.flatMap((chapter) => chapter.topics).filter((topic) => topic.screen);
  const exact = all.filter((topic) => topic.screen.toLowerCase() === screen);
  return exact.length ? exact : all.filter((topic) => screen.startsWith(`${topic.screen.toLowerCase()}/`));
}
