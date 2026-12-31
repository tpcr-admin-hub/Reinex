// The column names a farm's own file usually has, per field. A header is matched whole, never by a
// part of it: "טלפון הורה" must not fill the client's phone.
const COLUMN_NAMES = {
  customer: {
    first_name: ['שם פרטי', 'שם פרטי תלמיד', 'first name'],
    last_name: ['שם משפחה', 'משפחה', 'שם משפחה תלמיד', 'last name'],
    identity_number: ['תעודת זהות', 'ת.ז', 'תז', 'מספר זהות', 'מס זהות', 'תעודת זהות תלמיד', 'identity number'],
    customer_type: ['סוג לקוח', 'customer type'],
    is_active: ['פעיל', 'פעיל/לא פעיל', 'is active'],
    phone: ['טלפון', 'נייד', 'טלפון נייד', 'טלפון תלמיד', 'phone'],
    email: ['אימייל', 'מייל', 'דוא"ל', 'דואר אלקטרוני', 'email'],
    date_of_birth: ['תאריך לידה', 'ת. לידה', 'date of birth'],
    note_text: ['הערות', 'הערה', 'notes'],
  },
  guardian: {
    guardian_first_name: ['שם פרטי הורה', 'שם פרטי של ההורה', 'שם הורה פרטי', 'guardian first name'],
    guardian_last_name: ['שם משפחה הורה', 'שם משפחה של ההורה', 'guardian last name'],
    guardian_phone: ['טלפון הורה', 'נייד הורה', 'טלפון של ההורה', 'guardian phone'],
    guardian_email: ['אימייל הורה', 'מייל הורה', 'דוא"ל הורה', 'guardian email'],
  },
  service: {
    service_name: ['שם השירות', 'שם שירות', 'שירות', 'service name'],
    duration_minutes: ['משך בדקות', 'משך', 'duration minutes'],
    description: ['תיאור', 'description'],
  },
};
COLUMN_NAMES.guardian_link = {
  identity_number: COLUMN_NAMES.customer.identity_number,
  guardian_phone: COLUMN_NAMES.guardian.guardian_phone,
  relationship: ['קרבה', 'קרבה משפחתית', 'relationship'],
  is_primary: ['הורה ראשי', 'is primary'],
};

function normalizeColumnName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/["'״׳.*:]/g, '')
    .replace(/[\s_\-/]+/g, ' ')
    .trim();
}

/**
 * The columns to choose at first for one area of the import, by the names of the columns.
 * Only from one file (the one with the most matches), so a suggestion never asks for a join; a field
 * that two columns fit stays empty, for a person to choose.
 */
export function suggestFieldMap(entityType, sources = []) {
  let best = {};
  for (const source of sources) {
    const headers = source.headers || source.profile?.headers || [];
    const fieldMap = {};
    for (const [field, names] of Object.entries(COLUMN_NAMES[entityType] || {})) {
      const wanted = new Set(names.map(normalizeColumnName));
      const found = headers.filter((header) => wanted.has(normalizeColumnName(header)));
      if (found.length === 1) fieldMap[field] = { source_reference: source.sourceReference, column: found[0] };
    }
    if (Object.keys(fieldMap).length > Object.keys(best).length) best = fieldMap;
  }
  return best;
}
