/* eslint-env node */
/**
 * Everything the audit log can record has a Hebrew name on the screen: the events, record types,
 * categories, roles, details and coded values are read from the source of every writer in api/, and
 * each must have a name in src/lib/audit-labels.js or be listed there as technical.
 * A value the test cannot follow in the source fails it, until it is written in KNOWN_VALUES.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Linter } from 'eslint';

import { AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../api/_shared/audit-log.js';
import { DATED_SETTING_KEYS } from '../api/_shared/dated-settings.js';
import { DOCUMENT_ENTITY_TYPES } from '../api/_shared/document-access.js';
import { ORG_FEATURES } from '../api/_shared/org-features.js';
import { SETUP_SQL_SCRIPT } from '../database/setup-sql.js';
import { readSchema } from '../scripts/validate-query-columns.js';
import { TECHNICAL_DETAILS, TECHNICAL_FIELDS } from '../src/lib/audit-labels.js';
import {
  describeAuditDetails, formatAuditDetailValue, getAuditActionLabel, getAuditCategoryLabel, getAuditDetailLabel, getAuditFieldLabel,
  getAuditResourceLabel, getAuditRoleLabel,
} from '../src/lib/audit-log-ui.js';
import { formatCurrency } from '../src/lib/currency.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGLISH = /[a-z]{3,}/i;
const CONSTANTS = { AUDIT_ACTIONS, AUDIT_CATEGORIES };
/** The helpers hand on what their callers pass; the callers are read. */
const HELPERS = new Set(['api/_shared/audit-log.js', 'api/_shared/tenant-audit.js', 'api/_shared/money-audit.js']);

/** Values that come from a request or a table: `<file> <expression>` and every value it can have. */
const KNOWN_VALUES = {
  'api/documents/index.js entityType': DOCUMENT_ENTITY_TYPES,
  'api/documents/index.js existingDoc.entity_type': DOCUMENT_ENTITY_TYPES,
  'api/settings-student-tags/index.js CHANGE_BY_METHOD[method].action': ['create', 'rename', 'delete'],
  'api/system-admin-user-org-actions/index.js actionType': ['org_suspend', 'org_reactivate', 'impersonation_request'],
  'api/billing/index.js normalizeString(body?.account_type)': ['student', 'client_profile', 'hmo_provider'],
};

const KIND_OF_KEY = {
  eventType: 'event', actionType: 'event', actionCategory: 'category', resourceType: 'resource', userRole: 'role', actorRole: 'role', details: 'details',
};
const keyOf = (property) => property.key?.name ?? property.key?.value;

function collect(file, source) {
  const found = { event: new Set(), category: new Set(), resource: new Set(), role: new Set(), detail: new Set(), value: new Map(), access: [], unread: [] };

  const create = (context) => {
    const text = (node) => context.sourceCode.getText(node);
    const calls = [];

    /** The expressions an identifier can stand for: its initial values, or what callers in this file pass. */
    function originsOf(node) {
      let scope = context.sourceCode.getScope(node);
      let variable;
      while (scope && !(variable = scope.set.get(node.name))) scope = scope.upper;
      const definition = variable?.defs[0];
      if (!definition) return null;
      if (definition.type === 'Variable') {
        if (definition.node.id.type !== 'Identifier') return null;
        const written = variable.references.filter((reference) => reference.isWrite() && reference.writeExpr).map((reference) => reference.writeExpr);
        return written.length ? written : null;
      }
      if (definition.type !== 'Parameter') return null;
      const owner = definition.node;
      const name = owner.id?.name ?? owner.parent?.id?.name;
      const index = owner.params.findIndex((param) => param === definition.name || param.left === definition.name);
      if (!name || index < 0) return null;
      return calls.filter((call) => call.callee.name === name && call.arguments[index]).map((call) => call.arguments[index]);
    }

    /** Every string an expression can be; null in the list means "cannot be read". */
    function valuesOf(node, seen = new Set()) {
      if (!node || seen.has(node)) return [];
      seen.add(node);
      const known = KNOWN_VALUES[`${file} ${text(node)}`];
      if (known) return known;
      switch (node.type) {
        case 'Literal': return typeof node.value === 'string' ? [node.value] : [];
        case 'ConditionalExpression': return [...valuesOf(node.consequent, seen), ...valuesOf(node.alternate, seen)];
        case 'LogicalExpression': return [...valuesOf(node.left, seen), ...valuesOf(node.right, seen)];
        case 'TemplateLiteral': return node.quasis.slice(1).reduce(
          (starts, quasi, index) => starts.flatMap((start) => valuesOf(node.expressions[index], new Set(seen))
            .map((value) => (start === null || value === null ? null : start + value + quasi.value.cooked))),
          [node.quasis[0].value.cooked],
        );
        case 'MemberExpression': return [CONSTANTS[node.object.name]?.[node.property.name] ?? null];
        case 'Identifier': return node.name === 'undefined' ? [] : (originsOf(node)?.flatMap((origin) => valuesOf(origin, seen)) ?? [null]);
        default: return [null];
      }
    }

    function readDetails(node, seen = new Set()) {
      if (!node || seen.has(node)) return;
      seen.add(node);
      if (node.type === 'ObjectExpression') {
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') { readDetails(property.argument, seen); continue; }
          const key = keyOf(property);
          if (property.computed || TECHNICAL_DETAILS.has(key)) continue;
          // before and after hold fields of the record itself.
          found.detail.add(key);
          if (property.value.type === 'ObjectExpression') readDetails(property.value, seen);
          else for (const value of valuesOf(property.value)) if (value) found.value.set(`${key}=${value}`, [key, value]);
        }
      } else if (node.type === 'ConditionalExpression') {
        readDetails(node.consequent, seen); readDetails(node.alternate, seen);
      } else if (node.type === 'LogicalExpression') {
        readDetails(node.left, seen); readDetails(node.right, seen);
      } else if (node.type === 'Identifier') {
        originsOf(node)?.forEach((origin) => readDetails(origin, seen));
      }
    }

    return {
      CallExpression(node) { if (node.callee.type === 'Identifier') calls.push(node); },
      'Program:exit'() {
        for (const call of calls) {
          for (const argument of call.arguments.filter((item) => item.type === 'ObjectExpression')) {
            const properties = new Map(argument.properties.filter((item) => item.type === 'Property').map((item) => [keyOf(item), item.value]));
            if (call.callee.name === 'logRecordAccess') {
              found.access.push({
                types: valuesOf(properties.get('resourceType')), actions: valuesOf(properties.get('action')), refused: properties.has('refusedReason'),
              });
            }
            if (!/audit/i.test(call.callee.name) || !(properties.has('eventType') || properties.has('actionType'))) continue;
            // An entry of no farm is not on a farm's screen.
            if (text(properties.get('orgId') ?? call) === 'null') continue;
            for (const [key, value] of properties) {
              const kind = KIND_OF_KEY[key];
              if (kind === 'details') readDetails(value);
              else if (kind) {
                for (const read of valuesOf(value)) {
                  if (read !== null) found[kind].add(read);
                  // A role is the member's own, one of the four; only the written ones are checked.
                  else if (kind !== 'role') found.unread.push(`${file}: ${key} ${text(value)}`);
                }
              }
            }
          }
        }
      },
    };
  };

  const messages = new Linter({ configType: 'flat' }).verify(source, [{
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { audit: { rules: { names: { meta: { schema: [] }, create } } } },
    rules: { 'audit/names': 'error' },
  }], { filename: file, allowInlineConfig: false });
  assert.deepEqual(messages, []);
  return found;
}

const FILES = readdirSync(join(ROOT, 'api'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') && !entry.parentPath.includes('node_modules'))
  .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  .filter((file) => !HELPERS.has(file))
  .map((file) => [file, readFileSync(join(ROOT, file), 'utf8')])
  .filter(([, source]) => /audit|logRecordAccess/i.test(source));
const FOUND = FILES.map(([file, source]) => collect(file, source));
const all = (kind) => [...new Set(FOUND.flatMap((found) => [...found[kind]]))].sort();
const unnamed = (values, label) => values.filter((value) => ENGLISH.test(label(value)));

const SCHEMA = readSchema(SETUP_SQL_SCRIPT).tables;

test('every writer can be read', () => {
  assert.ok(FILES.length > 30, `only ${FILES.length} files were read`);
  assert.ok(all('event').length > 100, `only ${all('event').length} events were found`);
  assert.deepEqual(FOUND.flatMap((found) => found.unread), []);
});

test('every event has a Hebrew name', () => {
  const access = FOUND.flatMap((found) => found.access).flatMap(({ types, actions, refused }) => types.flatMap(
    (type) => actions.map((action) => `access.${type}.${action}${refused ? '.refused' : ''}`),
  ));
  assert.ok(access.length > 5);
  // Written by the database itself (setup-sql.js).
  const fromSql = [...SETUP_SQL_SCRIPT.matchAll(/INSERT INTO public\.audit_log[^;]*?VALUES \([^;]*?'([a-z_]+\.[a-z_.]+)'/g)].map((match) => match[1]);
  assert.ok(fromSql.length > 0);
  assert.deepEqual(unnamed([...all('event'), ...Object.values(AUDIT_ACTIONS), ...access, ...fromSql], getAuditActionLabel), []);
});

test('every record type, category and role has a Hebrew name', () => {
  const accessed = FOUND.flatMap((found) => found.access).flatMap(({ types }) => types);
  assert.deepEqual(unnamed([...all('resource'), ...accessed], getAuditResourceLabel), []);
  assert.deepEqual(unnamed([...all('category'), ...Object.values(AUDIT_CATEGORIES), 'data_retention'], getAuditCategoryLabel), []);
  assert.deepEqual(unnamed([...all('role'), 'owner', 'admin', 'office', 'member', 'system'], getAuditRoleLabel), []);
});

test('every detail that is shown has a Hebrew name', () => {
  assert.ok(all('detail').length > 80, `only ${all('detail').length} details were found`);
  assert.deepEqual(unnamed(all('detail'), getAuditDetailLabel), []);
});

test('every field that updated_fields can name has a Hebrew name', () => {
  const tables = ['Services', 'client_profiles', 'students', 'guardians', 'Employees', 'hmo_authorizations', 'forms', 'shared_form_blocks',
    'lesson_instances', 'lesson_participants', 'waiting_list_entries', 'lesson_templates', 'Documents'];
  const columns = tables.flatMap((table) => {
    const found = SCHEMA.get(table);
    assert.ok(found, `${table} is not in the snapshot`);
    return [...(found.keys ? found.keys() : found)].filter((column) => !TECHNICAL_FIELDS.has(column));
  });
  assert.deepEqual(unnamed([...new Set(columns)], getAuditFieldLabel), []);
});

test('every coded value has a Hebrew name', () => {
  const written = FOUND.flatMap((found) => [...found.value.values()]);
  assert.ok(written.length > 20, `only ${written.length} values were found`);

  // What the database allows in a column that is shown as a detail.
  const shown = new Set(all('detail'));
  const audited = 'client_profiles|employee_attendance_records|employee_leave_entries|finance_corrections|hmo_authorizations|lesson_instances|lesson_participants|lesson_template_overrides|shared_form_blocks|waiting_list_entries';
  const allowed = [...SETUP_SQL_SCRIPT.matchAll(new RegExp(`CONSTRAINT (?:${audited})_\\w+_check\\s+CHECK \\((\\w+) IN \\(([^)]*)\\)`, 'g'))]
    .filter((match) => shown.has(match[1]))
    .flatMap((match) => match[2].split(',').map((value) => [match[1], value.trim().replaceAll("'", '')]));
  assert.ok(allowed.length > 15, `only ${allowed.length} allowed values were found`);

  const refusals = [...readFileSync(join(ROOT, 'api/_shared/document-access.js'), 'utf8').matchAll(/refuse\(\d+, '(\w+)'\)/g)]
    .map((match) => ['reason', match[1]]);
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((day) => ['day_of_week', day]);
  const settings = ['document_definitions', 'instructor_document_definitions', 'instructor_types', 'instructors_can_view_inactive_students',
    'org_documents_member_visibility', ...DATED_SETTING_KEYS].map((key) => ['keys', key]);
  const features = ORG_FEATURES.map((feature) => ['permission_key', feature.key]);

  const missing = [...written, ...allowed, ...refusals, ...days, ...settings, ...features]
    .filter(([key, value]) => {
      const shownAs = formatAuditDetailValue(value, key);
      // An internet name (Amazon S3) is a name; the code itself is not.
      return shownAs === value ? /[a-z]/i.test(value) : shownAs.startsWith('תקלה טכנית');
    })
    .map(([key, value]) => `${key}: ${value}`);
  assert.deepEqual([...new Set(missing)].sort(), []);
});

test('ids are told as names, and a change as what it was before', () => {
  const [service, person] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const names = { [service]: 'רכיבה טיפולית', [person]: 'דנה לוי' };
  const told = (details, subjectName) => describeAuditDetails(details, { names, subjectName }).map((row) => `${row.label}: ${row.value}`);

  assert.deepEqual(told({ rate_before: 9000, rate_after: 10000, effective_date: '2027-01-01', pay_basis: 'lesson_hourly', service_id: service }), [
    'מתאריך: 1.1.2027', `תעריף קודם: ${formatCurrency(9000)}`, `תעריף חדש: ${formatCurrency(10000)}`, 'סוג התעריף: לשעת הדרכה', 'שירות: רכיבה טיפולית',
  ]);
  assert.deepEqual(told({ entity_type: 'student', entity_id: person, file_size: 10, storage_mode: 'managed' }), ['שייך ל: דנה לוי']);
  assert.deepEqual(told({ student_id: person, client_profile_id: service }, 'דנה לוי'), []);
  assert.deepEqual(told({ service_ids: [service, person.replace('2', '3')] }), ['שירותים: רכיבה טיפולית, ועוד 1']);
  assert.deepEqual(told({
    before: { time_of_day: '09:00', day_of_week: 'monday', is_active: true }, updates: { time_of_day: '10:00', duration_minutes: 45 },
    after: { time_of_day: '10:00', day_of_week: 'monday', is_active: true }, add_student_ids: [],
  }), ['שעה: 10:00 (לפני כן: 09:00)', 'משך: 45']);
  assert.deepEqual(told({ updated_fields: ['notes', 'updated_at', 'org_id'] }), ['שדות שעודכנו: הערות']);
  assert.deepEqual(told({ previous_status: 'scheduled', next_status: 'attended', origin: 'api/x' }), ['סטטוס קודם: מתוכנן', 'סטטוס חדש: נכח/ה']);
});
