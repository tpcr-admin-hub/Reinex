// Imported, or left out by a person's own choice in the review.
const SETTLED = new Set(['committed', 'skipped']);

const LEFT_LABELS = {
  blocked: 'חסומות',
  blocked_by_dependency: 'ממתינות לרשומה אחרת',
  needs_review: 'ממתינות לבדיקה',
  failed: 'נכשלו',
  ready: 'מוכנות שלא הועברו',
};

/** What an import left behind: how many records were not imported, and why, for the closing message. */
export function summarizeNotImported(candidates) {
  const counts = new Map();
  for (const candidate of candidates || []) {
    if (SETTLED.has(candidate?.status)) continue;
    const label = LEFT_LABELS[candidate?.status] || 'לא הועברו';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return { total, failed: counts.get(LEFT_LABELS.failed) || 0, text: [...counts].map(([label, count]) => `${label}: ${count}`).join(' · ') };
}
