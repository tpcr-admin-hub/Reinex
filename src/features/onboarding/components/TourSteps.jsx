/**
 * Tour step definitions for admin/owner and member/instructor roles
 * Each step targets a specific UI element and provides contextual help
 */

function findVisibleElement(selector) {
  if (!selector) return null;

  const candidates = document.querySelectorAll(selector);
  for (const element of candidates) {
    if (!element) continue;

    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    const hasSize = rect.width > 0 && rect.height > 0;
    const isHidden =
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      parseFloat(style.opacity || '1') === 0;

    if (!isHidden && hasSize) {
      return element;
    }
  }

  return null;
}

const selectVisible = (selector) => () => findVisibleElement(selector);

export const adminTourSteps = [
  {
    element: 'body',
    popover: {
      title: 'ברוכים הבאים לריינקס! 👋',
      description: 'מערכת לניהול ותיעוד מפגשים עם תלמידים. בואו נעשה סיור קצר כדי להכיר את התכונות העיקריות.',
      side: 'over',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="calendar"]'),
    popover: {
      title: 'היומן',
      description: 'היומן הוא מסך הבית - מכאן רואים את השיעורים, ודרך התפריט עוברים לכל המסכים המרכזיים.',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="students"]'),
    popover: {
      title: 'ניהול תלמידים',
      description: 'ב"תלמידים" מוסיפים תלמידים חדשים, ורואים לכל אחד את הפרטים, השיעורים והכספים.',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="services"]'),
    popover: {
      title: 'מאיפה מתחילים',
      description: 'חווה חדשה מתחילה ב"שירותים": אילו שיעורים יש, כמה זמן ובאיזה מחיר. אחר כך ב"עובדים": מי מדריך ובאילו שעות. ואז תלמידים ושיעורים.',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="settings"]'),
    popover: {
      title: 'הגדרות ארגון',
      description: 'כאן קובעים כללי חיוב, קופות, תגיות ומסמכים. עובדים מוסיפים ומזמינים בעמוד "עובדים".',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: 'body',
    popover: {
      title: 'מוכנים להתחיל! 🚀',
      description: 'זהו! אתם מוכנים להתחיל. לכל פעולה יש הסבר עם צילומי מסך בכפתור "מדריך" (בטלפון: "תפריט"). את הסיור אפשר להפעיל שוב מההגדרות.',
      side: 'over',
      align: 'center',
    },
  },
];

export const memberTourSteps = [
  {
    element: 'body',
    popover: {
      title: 'ברוכים הבאים לריינקס! 👋',
      description: 'מערכת לתיעוד ומעקב אחר המפגשים שלכם עם תלמידים. בואו נעשה סיור קצר כדי להכיר את המערכת.',
      side: 'over',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="calendar"]'),
    popover: {
      title: 'היומן',
      description: 'היומן הוא מסך הבית - מכאן רואים את השיעורים שלכם, ודרך התפריט עוברים למסכים המרכזיים.',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: selectVisible('[data-tour="students"]'),
    popover: {
      title: 'התלמידים שלי',
      description: 'ב"תלמידים" רואים את רשימת התלמידים שלכם ואת ההתקדמות שלהם.',
      side: 'top',
      align: 'center',
    },
  },
  {
    element: 'body',
    popover: {
      title: 'מוכנים להתחיל! 🚀',
      description: 'זהו! אתם מוכנים להתחיל. לכל פעולה יש הסבר עם צילומי מסך בכפתור "מדריך" (בטלפון: "תפריט"). את הסיור אפשר להפעיל שוב מההגדרות.',
      side: 'over',
      align: 'center',
    },
  },
];

export function getTourSteps(isAdmin) {
  return isAdmin ? adminTourSteps : memberTourSteps;
}
