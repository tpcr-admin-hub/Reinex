/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import {
  ensureMembership,
  isAdminRole,
  normalizeString,
  parseRequestBody,
  readEnv,
  respond,
  resolveOrgId,
  UUID_PATTERN,
  withOrgScope,
  withUserMessage,
} from '../_shared/org-bff.js';
import { withEmbeddedStatusToday } from '../_shared/client-status.js';
import {
  coerceBooleanFlag,
  coerceNationalId,
  coerceOptionalText,
  coerceTags,
} from '../_shared/student-validation.js';
import { parseCsv } from '../_shared/csv.js';
import { createActorClient } from '../_shared/history-actor.js';
import { selectInChunks } from '../_shared/query-chunks.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';

const ID_COLUMN_CANDIDATES = ['system_uuid', 'student_id', 'id', 'מזהה מערכת (uuid)', 'מזהה מערכת'];
const IGNORED_COLUMNS = ['extraction_reason', 'סיבת ייצוא']; // Columns to skip during import
const CLEAR_SENTINEL = 'CLEAR'; // Special value to explicitly clear optional fields
const MAX_ROWS = 2000;

function normalizeTagsForCsv(raw) {
  if (typeof raw !== 'string') {
    return raw;
  }
  return raw.replace(/[;|]/g, ',');
}

function addIfChanged(updates, key, newValue, existingValue) {
  if (JSON.stringify(existingValue ?? null) !== JSON.stringify(newValue ?? null)) {
    updates[key] = newValue;
  }
}

function shouldClearField(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toUpperCase();
  return trimmed === CLEAR_SENTINEL || trimmed === '-';
}

function isEmptyCell(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

function formatFailure({ lineNumber, studentId, name, code, message }) {
  return {
    line_number: lineNumber,
    student_id: studentId,
    name,
    code,
    message,
  };
}

export default async function handler(context, req) {
  const env = readEnv(context);
  const supabaseAdminConfig = readSupabaseAdminConfig(env);

  if (!supabaseAdminConfig.supabaseUrl || !supabaseAdminConfig.serviceRoleKey) {
    context.log?.error?.('students-maintenance-import missing Supabase admin credentials');
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authClient = createSupabaseAdminClient(supabaseAdminConfig);

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const authResult = await authClient.auth.getUser(authorization.token).catch((authError) => {
    context.log?.error?.('students-maintenance-import failed to validate token', { message: authError?.message });
    return { error: authError, data: null };
  });
  if (authResult.error || !authResult.data?.user?.id) {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const userId = authResult.data.user.id;
  // Writes carry the user to history_log (api/_shared/history-actor.js).
  const supabase = createActorClient(supabaseAdminConfig, { userId, requestId: context.invocationId });
  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);

  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  const csvText = normalizeString(body?.csv_text);
  if (!csvText) {
    return respond(context, 400, { message: 'missing_csv' });
  }

  // Support dry-run mode for preview
  const dryRun = body?.dry_run === true;
  const excludedIds = Array.isArray(body?.excluded_ids) ? body.excluded_ids : [];

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    context.log?.error?.('students-maintenance-import failed to verify membership', {
      message: membershipError?.message,
      orgId,
      userId,
    });
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId });
  }

  if (!role || !isAdminRole(role)) {
    return respond(context, 403, { message: 'forbidden' });
  }

  const parsed = parseCsv(csvText);
  if (parsed.malformed) {
    return respond(context, 400, { message: 'malformed_csv' });
  }
  if (!parsed.columns.length || !parsed.rows.length) {
    return respond(context, 400, { message: 'empty_csv' });
  }

  if (parsed.rows.length > MAX_ROWS) {
    return respond(context, 400, { message: 'too_many_rows', limit: MAX_ROWS });
  }

  // Optional tag mappings: { "unmatched_tag_name": "target_tag_id" }
  // We parse first, then validate against catalog after it's loaded.
  const tagMappings = new Map();
  if (body?.tag_mappings && typeof body.tag_mappings === 'object') {
    for (const [unmatchedName, targetTagId] of Object.entries(body.tag_mappings)) {
      if (typeof targetTagId === 'string' && UUID_PATTERN.test(targetTagId)) {
        const normalized = normalizeString(unmatchedName);
        if (normalized) {
          tagMappings.set(normalized.toLowerCase(), targetTagId);
        }
      }
    }
  }

  const idColumn = parsed.columns.find((col) => ID_COLUMN_CANDIDATES.includes(col.toLowerCase()));
  if (!idColumn) {
    return respond(context, 400, { message: 'missing_id_column' });
  }

  // Validate column names - detect unrecognized columns to help users catch typos
  const COLUMN_MAPPING = {
    // UUID columns
    'system_uuid': 'מזהה מערכת',
    'student_id': 'מזהה מערכת',
    'id': 'מזהה מערכת',
    'מזהה מערכת (uuid)': 'מזהה מערכת',
    'מזהה מערכת': 'מזהה מערכת',
    // Name
    'name': 'שם התלמיד',
    'student_name': 'שם התלמיד',
    'שם התלמיד': 'שם התלמיד',
    // National ID
    'national_id': 'מספר זהות',
    'nationalid': 'מספר זהות',
    'מספר זהות': 'מספר זהות',
    // Contact name
    'contact_name': 'שם איש קשר',
    'contactname': 'שם איש קשר',
    'שם איש קשר': 'שם איש קשר',
    // Contact phone
    'contact_phone': 'טלפון',
    'contactphone': 'טלפון',
    'טלפון': 'טלפון',
    // Instructor
    'assigned_instructor_name': 'שם מדריך',
    'assigned_instructor': 'שם מדריך',
    'instructor_name': 'שם מדריך',
    'instructor': 'שם מדריך',
    'שם מדריך': 'שם מדריך',
    // Service
    'default_service': 'שירות ברירת מחדל',
    'service': 'שירות ברירת מחדל',
    'שירות ברירת מחדל': 'שירות ברירת מחדל',
    // Day
    'default_day_of_week': 'יום ברירת מחדל',
    'day': 'יום ברירת מחדל',
    'יום ברירת מחדל': 'יום ברירת מחדל',
    // Time
    'default_session_time': 'שעת מפגש ברירת מחדל',
    'session_time': 'שעת מפגש ברירת מחדל',
    'sessiontime': 'שעת מפגש ברירת מחדל',
    'שעת מפגש ברירת מחדל': 'שעת מפגש ברירת מחדל',
    // Notes
    'notes': 'הערות',
    'הערות': 'הערות',
    // Tags
    'tags': 'תגיות',
    'tag_ids': 'תגיות',
    'תגיות': 'תגיות',
    // Active status
    'is_active': 'פעיל',
    'active': 'פעיל',
    'status': 'פעיל',
    'פעיל': 'פעיל',
    // Export metadata (can be safely ignored)
    'extraction_reason': null,
    'סיבת ייצוא': null,
  };

  const unrecognizedColumns = parsed.columns.filter(
    (col) => !Object.prototype.hasOwnProperty.call(COLUMN_MAPPING, col.toLowerCase())
  );

  if (unrecognizedColumns.length > 0) {
    // Get unique Hebrew names for all valid columns (excluding nulls and duplicates)
    const validHebrewNames = [...new Set(
      Object.values(COLUMN_MAPPING).filter(name => name !== null)
    )].sort();
    
    const invalidColumnsList = unrecognizedColumns.join(', ');
    const validColumnsList = validHebrewNames.join(', ');
    
    return respond(context, 400, withUserMessage({
      code: 'unrecognized_columns',
      message: `ערך "${invalidColumnsList}" אינו חוקי`,
      columns: unrecognizedColumns,
      hint: `ערכים חוקיים: ${validColumnsList}`,
    }));
  }

  const stagedRows = parsed.rows.map((row, index) => ({
    lineNumber: index + 2, // account for header
    studentId: normalizeString(row[idColumn]),
    raw: row,
  }));

  const validIds = Array.from(new Set(stagedRows
    .map((entry) => entry.studentId)
    .filter((id) => id && UUID_PATTERN.test(id))));

  // Fetch student tags for name-to-ID lookup
  const { data: tagsSettings, error: tagsError } = await withOrgScope(supabase, 'Settings', orgId)
    .select('settings_value')
    .eq('key', 'student_tags')
    .maybeSingle();
  if (tagsError) {
    return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_load_tags', error: tagsError, orgId, userId });
  }

  const tagByName = new Map();
  const tagById = new Map();
  if (tagsSettings?.settings_value) {
    const tags = Array.isArray(tagsSettings.settings_value) ? tagsSettings.settings_value : [];
    for (const tag of tags) {
      if (tag?.id && tag?.name) {
        tagById.set(tag.id, tag);
        tagByName.set(normalizeString(tag.name).toLowerCase(), tag.id);
      }
    }
  }

  // Validate tag mappings against catalog to prevent typos from persisting unknown IDs
  if (tagMappings.size > 0) {
    const invalidMappings = [];
    for (const [nameKey, targetTagId] of tagMappings.entries()) {
      if (!tagById.has(targetTagId)) {
        invalidMappings.push({ source: nameKey, target: targetTagId });
      }
    }
    if (invalidMappings.length > 0) {
      return respond(context, 400, {
        code: 'invalid_tag_mappings',
        message: 'mappings_must_point_to_existing_tags',
        invalid_mappings: invalidMappings,
        available_tags: Array.from(tagById.values()).map(tag => ({ id: tag.id, name: tag.name })),
      });
    }
  }

  let existingStudents = [];
  if (validIds.length > 0) {
    const { data, error: fetchError } = await selectInChunks(
      () => withOrgScope(supabase, 'students', orgId)
        .select('id, client_profile_id, notes_internal, client_profiles!client_profile_id(id, first_name, last_name, identity_number, tags)'),
      'id',
      validIds,
    );

    if (fetchError) {
      context.log?.error?.('students-maintenance-import failed to fetch students', { message: fetchError.message, orgId });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_fetch_students', error: fetchError, orgId, userId });
    }

    // is_active is the status today (client_settings_history), not a column.
    try {
      existingStudents = await withEmbeddedStatusToday(supabase, orgId, data || [], { profileKey: 'client_profiles' });
    } catch (statusError) {
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_fetch_students', error: statusError, orgId, userId });
    }
  }

  const existingMap = new Map();
  for (const student of existingStudents || []) {
    if (student?.id) {
      // Flatten client_profiles into existing for easy access
      const profile = student.client_profiles || {};
      existingMap.set(student.id, {
        ...student,
        name: [profile.first_name, profile.last_name].filter(Boolean).join(' '),
        identity_number: profile.identity_number,
        is_active: profile.is_active,
        tags: profile.tags,
      });
    }
  }

  // First pass: collect all unmatched tag names across all rows
  const unmatchedTags = new Set();
  for (const entry of stagedRows) {
    const { raw } = entry;
    const tagsInput = normalizeTagsForCsv(raw?.tags ?? raw?.Tags ?? raw?.['תגיות']);
    const tags = coerceTags(tagsInput);
    if (tags.valid && tags.value) {
      for (const tagName of tags.value) {
        const nameKey = normalizeString(tagName).toLowerCase();
        if (!tagByName.has(nameKey) && !tagMappings.has(nameKey)) {
          unmatchedTags.add(tagName);
        }
      }
    }
  }

  // If there are unmatched tags, return them for user mapping
  if (unmatchedTags.size > 0) {
    return respond(context, 400, withUserMessage({
      code: 'unmatched_tags',
      message: 'חלק מהתוויות בקובץ CSV לא נמצאו בקטלוג. אנא מפה אותן לתוויות קיימות.',
      unmatched_tags: Array.from(unmatchedTags),
      available_tags: Array.from(tagById.values()).map(tag => ({ id: tag.id, name: tag.name })),
    }));
  }

  const failures = [];
  const candidates = [];

  for (const entry of stagedRows) {
    const { lineNumber, studentId, raw } = entry;
    if (!studentId || !UUID_PATTERN.test(studentId)) {
      failures.push(formatFailure({
        lineNumber,
        studentId,
        name: normalizeString(raw?.name) || '',
        code: 'invalid_student_id',
        message: 'שורת ה-CSV חסרה מזהה תלמיד חוקי.',
      }));
      continue;
    }

    const existing = existingMap.get(studentId);
    if (!existing) {
      failures.push(formatFailure({
        lineNumber,
        studentId,
        name: normalizeString(raw?.name) || '',
        code: 'student_not_found',
        message: 'התלמיד לא נמצא במערכת.',
      }));
      continue;
    }

    const updates = {};
    const displayName = normalizeString(raw?.name ?? raw?.['שם התלמיד']) || existing.name || '';

    // name column is deprecated in Reinex (split into first_name/middle_name/last_name) — skip write

    const nationalIdRaw = raw?.national_id ?? raw?.NationalId ?? raw?.nationalId ?? raw?.['מספר זהות'];
    const national = coerceNationalId(nationalIdRaw);
    if (national.provided) {
      if (!national.valid) {
        failures.push(formatFailure({
          lineNumber,
          studentId,
          name: displayName,
          code: 'invalid_national_id',
          message: `ערך "${nationalIdRaw}" אינו חוקי עבור מספר זהות. יש להזין 5-12 ספרות.`,
        }));
        continue;
      }
      addIfChanged(updates, 'identity_number', national.value, existing.identity_number);
    }

    // The contact, the instructor, the service, the day and the time are exported for information:
    // they belong to the guardians and to the lesson templates, and are not changed from this file.

    const notesRaw = raw?.notes ?? raw?.Notes ?? raw?.['הערות'];
    if (!isEmptyCell(notesRaw)) {
      if (shouldClearField(notesRaw)) {
        addIfChanged(updates, 'notes_internal', null, existing.notes_internal);
      } else {
        const notes = coerceOptionalText(notesRaw);
        if (notes.valid && notes.value !== undefined) {
          addIfChanged(updates, 'notes_internal', notes.value, existing.notes_internal);
        }
      }
    }

    const tagsRaw = raw?.tags ?? raw?.tag_ids ?? raw?.Tags ?? raw?.['תגיות'];
    const tagsInput = normalizeTagsForCsv(tagsRaw);
    const tags = coerceTags(tagsInput);
    if (!tags.valid) {
      failures.push(formatFailure({
        lineNumber,
        studentId,
        name: displayName,
        code: 'invalid_tags',
        message: 'תוויות אינן חוקיות.',
      }));
      continue;
    }
    // Convert tag names to IDs using lookup map, with fallback to user mappings
    if (tags.value !== undefined && tags.value !== null) {
      const tagIds = tags.value
        .map((tagName) => {
          const normalizedName = normalizeString(tagName).toLowerCase();
          // Try direct lookup first
          return tagByName.get(normalizedName) || tagMappings.get(normalizedName) || null;
        })
        .filter(Boolean); // Filter out null values for unmatched tags
      if (tags.value.length > 0 && tagIds.length === 0) {
        // All provided tags were invalid
        failures.push(formatFailure({
          lineNumber,
          studentId,
          name: displayName,
          code: 'invalid_tags',
          message: 'אף תווית מסופקת לא נמצאה בקטלוג התוויות.',
        }));
        continue;
      }
      addIfChanged(updates, 'tags', tagIds.length ? tagIds : null, existing.tags);
    }

    const isActiveRaw = raw?.is_active ?? raw?.active ?? raw?.status ?? raw?.['פעיל'];
    const isActive = coerceBooleanFlag(isActiveRaw, { defaultValue: existing.is_active, allowUndefined: true });
    if (!isActive.valid) {
      failures.push(formatFailure({
        lineNumber,
        studentId,
        name: displayName,
        code: 'invalid_is_active',
        message: `ערך "${isActiveRaw}" אינו חוקי עבור סטטוס. ערכים חוקיים: כן, לא, פעיל, לא פעיל, true, false, 1, 0`,
      }));
      continue;
    }
    if (isActive.provided) {
      addIfChanged(updates, 'is_active', isActive.value, existing.is_active);
    }

    const desiredNationalId = Object.prototype.hasOwnProperty.call(updates, 'identity_number')
      ? updates.identity_number
      : existing.identity_number;
    candidates.push({
      lineNumber,
      studentId,
      displayName,
      updates,
      existing,
      desiredNationalId,
    });
  }

  const nationalConflicts = new Set();
  const nationalMap = new Map();
  for (const candidate of candidates) {
    if (!candidate.desiredNationalId) {
      continue;
    }
    const existing = nationalMap.get(candidate.desiredNationalId);
    if (existing && existing.studentId !== candidate.studentId) {
      nationalConflicts.add(candidate.studentId);
      nationalConflicts.add(existing.studentId);
    } else {
      nationalMap.set(candidate.desiredNationalId, candidate);
    }
  }

  if (nationalConflicts.size > 0) {
    for (const candidate of candidates) {
      if (nationalConflicts.has(candidate.studentId)) {
        failures.push(formatFailure({
          lineNumber: candidate.lineNumber,
          studentId: candidate.studentId,
          name: candidate.displayName,
          code: 'duplicate_national_id_in_file',
          message: 'קיימת התנגשות תעודת זהות בקובץ הייבוא.',
        }));
      }
    }
  }

  const filteredCandidates = candidates.filter((candidate) => !nationalConflicts.has(candidate.studentId));
  const nationalIdsToCheck = Array.from(new Set(
    filteredCandidates
      .filter((candidate) => candidate.desiredNationalId && candidate.desiredNationalId !== candidate.existing.identity_number)
      .map((candidate) => candidate.desiredNationalId),
  ));

  if (nationalIdsToCheck.length) {
    const { data: conflicts, error: nationalLookupError } = await selectInChunks(
      () => withOrgScope(supabase, 'client_profiles', orgId).select('id, identity_number'),
      'identity_number',
      nationalIdsToCheck,
    );

    if (nationalLookupError) {
      context.log?.error?.('students-maintenance-import failed to validate national ids', { message: nationalLookupError.message, orgId });
      return respondTrackedError(context, req, supabase, { status: 500, message: 'failed_to_validate_national_id', error: nationalLookupError, orgId, userId });
    }

    const conflictMap = new Map();
    for (const conflict of conflicts || []) {
      if (conflict?.identity_number) {
        conflictMap.set(conflict.identity_number, conflict);
      }
    }

    for (const candidate of filteredCandidates) {
      if (!candidate.desiredNationalId) continue;
      const conflict = conflictMap.get(candidate.desiredNationalId);
      if (conflict && conflict.id !== candidate.existing.client_profile_id) {
        failures.push(formatFailure({
          lineNumber: candidate.lineNumber,
          studentId: candidate.studentId,
          name: candidate.displayName,
          code: 'duplicate_national_id',
          message: 'תעודת הזהות כבר קיימת אצל תלמיד אחר.',
        }));
      }
    }
  }

  const blockedIds = new Set(failures.map((failure) => failure.student_id));
  let actionableCandidates = filteredCandidates.filter((candidate) => !blockedIds.has(candidate.studentId));

  // In dry-run mode, return preview without applying changes
  if (dryRun) {
    const previews = actionableCandidates.map((candidate) => {
      const { updates, studentId, displayName, existing, lineNumber } = candidate;
      const changes = {};
      
      for (const [field, newValue] of Object.entries(updates || {})) {
        changes[field] = {
          old: existing[field],
          new: newValue,
        };
      }
      
      return {
        student_id: studentId,
        name: displayName,
        line_number: lineNumber,
        changes,
        has_changes: Object.keys(changes).length > 0,
      };
    });
    
    return respond(context, 200, {
      dry_run: true,
      total_rows: stagedRows.length,
      preview_count: previews.length,
      failed_count: failures.length,
      previews,
      failed: failures,
    });
  }

  // Filter out excluded IDs if provided (user deselected some changes)
  if (excludedIds.length > 0) {
    const excludedSet = new Set(excludedIds);
    actionableCandidates = actionableCandidates.filter((candidate) => !excludedSet.has(candidate.studentId));
  }

  const successes = [];
  for (const candidate of actionableCandidates) {
    const { updates, studentId, displayName } = candidate;
    if (!updates || Object.keys(updates).length === 0) {
      // Skip students with no actual changes (don't count as success)
      continue;
    }

    // One student is saved whole or not at all; a status change applies from today (update_student).
    const { notes_internal: notesInternal, is_active: isActive, ...profile } = updates;
    const { error: updateError } = await supabase.rpc('update_student', {
      p_org_id: orgId,
      p_student_id: studentId,
      p_changes: {
        profile,
        student: notesInternal === undefined ? {} : { notes_internal: notesInternal },
        metadata: { updated_by: userId, updated_at: new Date().toISOString(), updated_role: role },
        ...(isActive === undefined ? {} : { is_active: isActive, status_notes: 'עודכן מקובץ תחזוקת תלמידים' }),
      },
      p_expected_updated_at: null,
      p_actor_user_id: userId,
    });

    if (updateError) {
      const duplicate = updateError.message === 'duplicate_identity_number';
      if (!duplicate) {
        context.log?.error?.('students-maintenance-import failed to update a student', { studentId, orgId, message: updateError.message });
      }
      failures.push(formatFailure({
        lineNumber: candidate.lineNumber,
        studentId,
        name: displayName,
        code: duplicate ? 'duplicate_national_id' : 'update_failed',
        message: duplicate ? 'תעודת הזהות כבר קיימת אצל תלמיד אחר.' : 'עדכון התלמיד נכשל. שום פרט מהשורה לא נשמר.',
      }));
      continue;
    }

    successes.push({
      student_id: studentId,
      name: displayName,
      changed_fields: Object.keys(updates),
    });
  }

  // Log bulk update to audit log
  if (successes.length > 0) {
    await logAuditEvent(supabase, {
      orgId,
      userId,
      userEmail: authResult.data.user.email,
      userRole: role,
      actionType: AUDIT_ACTIONS.STUDENTS_BULK_UPDATE,
      actionCategory: AUDIT_CATEGORIES.STUDENTS,
      resourceType: 'students_bulk',
      resourceId: orgId,
      details: {
        total_rows: stagedRows.length,
        updated_count: successes.length,
        failed_count: failures.length,
        updated_students: successes.map((s) => ({ id: s.student_id, fields: s.changed_fields })),
      },
    });
  }

  return respond(context, 200, {
    total_rows: stagedRows.length,
    updated_count: successes.length,
    failed_count: failures.length,
    updated: successes,
    failed: failures,
  });
}
