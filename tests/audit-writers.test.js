/* eslint-env node */
/**
 * Every writer of the audit log, read from its source: an entry names the record and the changed
 * fields and never carries a personal value or a whole row (docs/project-rules/90, "Audit log").
 * The shared helpers also drop such a value when they run (api/_shared/audit-content.js); this test
 * points at the call that passes it.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Linter } from 'eslint';

import { isPersonalKey } from '../api/_shared/audit-content.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The helpers, and two entries written in place: an administrator's attempt and an import decision (counts and a reason). */
const DIRECT_WRITERS = new Set([
  'api/_shared/audit-log.js',
  'api/_shared/tenant-audit.js',
  'api/_shared/org-bff.js',
  'api/system-admin-import-candidates/index.js',
]);

const WRITER_NAME = /audit/i;
const keyOf = (property) => property.key?.name ?? property.key?.value;

/** A flag, a number or an empty value says that something is there, not what it is. */
function isFlag(node) {
  if (node.type === 'Literal') return typeof node.value !== 'string' || node.value === '';
  return (node.type === 'UnaryExpression' && node.operator === '!')
    || (node.type === 'BinaryExpression' && /^[=!<>]/.test(node.operator))
    || (node.type === 'CallExpression' && node.callee.name === 'Boolean');
}

function create(context) {
  const report = (node, message) => context.report({ node, message });
  const calls = [];
  const initial = new Map();
  const functions = new Map();
  const checked = new Set();

  function checkIdentifier(node) {
    if (initial.has(node.name)) initial.get(node.name).forEach(checkDetails);
    // A wrapper hands on the details its caller gave it; the caller's own object is checked.
    else if (node.name !== 'details' && node.name !== 'undefined') report(node, `details come from "${node.name}", which is not an object written in this file`);
  }

  function checkDetails(node) {
    if (!node || checked.has(node)) return;
    checked.add(node);
    switch (node.type) {
      case 'ObjectExpression':
        for (const property of node.properties) {
          if (property.type === 'SpreadElement') checkDetails(property.argument);
          else checkValue(keyOf(property), property);
        }
        return;
      case 'ConditionalExpression': checkDetails(node.consequent); checkDetails(node.alternate); return;
      case 'LogicalExpression': checkDetails(node.right); if (node.operator !== '&&') checkDetails(node.left); return;
      case 'Identifier': checkIdentifier(node); return;
      case 'CallExpression':
        if (functions.has(node.callee.name)) functions.get(node.callee.name).forEach(checkDetails);
        else report(node, 'details come from a call this test cannot read');
        return;
      case 'Literal': return;
      default: report(node, 'a whole value is copied into the details; name its fields');
    }
  }

  function checkValue(key, property) {
    const { value } = property;
    if (!property.computed && isPersonalKey(String(key)) && !isFlag(value)) {
      report(property, `"${key}" is a personal value; keep the id or the field name`);
    } else if (value.type === 'ObjectExpression') {
      checkDetails(value);
    } else if (value.type === 'ConditionalExpression' || value.type === 'LogicalExpression') {
      for (const side of [value.consequent ?? value.left, value.alternate ?? value.right]) checkValue(key, { ...property, value: side });
    } else if (value.type === 'MemberExpression' && value.property.name === 'message' && /err/i.test(value.object.name ?? value.object.property?.name ?? '')) {
      report(property, 'an error message can quote a value; use auditErrorCode(error)');
    }
  }

  return {
    VariableDeclarator(node) {
      if (node.id.type === 'Identifier' && node.init) initial.set(node.id.name, [...(initial.get(node.id.name) || []), node.init]);
    },
    FunctionDeclaration(node) {
      if (node.id) functions.set(node.id.name, node.body.body.filter((line) => line.type === 'ReturnStatement').map((line) => line.argument));
    },
    CallExpression(node) {
      if (node.callee.type === 'Identifier' && WRITER_NAME.test(node.callee.name)) calls.push(node);
      const source = node.callee.object;
      if (node.callee.property?.name === 'insert' && source?.callee?.property?.name === 'from'
        && source.arguments[0]?.value === 'audit_log' && !DIRECT_WRITERS.has(context.filename.replaceAll('\\', '/'))) {
        report(node, 'write to audit_log through logAuditEvent, logSystemAuditEvent or logTenantAuditEvent');
      }
    },
    'Program:exit'() {
      for (const call of calls) {
        for (const argument of call.arguments.filter((item) => item.type === 'ObjectExpression')) {
          const keys = argument.properties.map((property) => (property.type === 'Property' ? keyOf(property) : '...'));
          if ((keys.includes('eventType') || keys.includes('actionType')) && !keys.includes('orgId') && !keys.includes('...')) {
            report(argument, 'the entry has no orgId, so the farm does not see it (orgId: null for an event of no org)');
          }
          for (const property of argument.properties) {
            const key = property.type === 'Property' ? keyOf(property) : null;
            if (/^(before|after)_?state$/i.test(key || '')) report(property, 'an entry holds no state before or after; history_log has it');
            if (key === 'details' || key === 'metadata') checkDetails(property.value);
          }
        }
      }
    },
  };
}

const CONFIG = [{
  files: ['**/*.js'],
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  plugins: { audit: { rules: { content: { meta: { schema: [] }, create } } } },
  rules: { 'audit/content': 'error' },
}];

/** The rule's findings in one source; a disable comment does not silence it. */
function problemsOf(source, filename) {
  return new Linter({ configType: 'flat' })
    .verify(source, CONFIG, { filename, allowInlineConfig: false })
    .map((problem) => `${filename}:${problem.line} ${problem.message}`);
}

test('no writer in api/ stores a personal value or a whole row', () => {
  const files = readdirSync(join(ROOT, 'api'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') && !entry.parentPath.includes('node_modules'))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  const sources = files.map((file) => [file, readFileSync(join(ROOT, file), 'utf8')]).filter(([, source]) => /audit/i.test(source));
  assert.ok(sources.length > 30, `only ${sources.length} files were read`);
  assert.deepEqual(sources.flatMap(([file, source]) => problemsOf(source, file)), []);
});

test('the check finds each kind of value', () => {
  const found = (source) => problemsOf(source, 'api/example/index.js').length;
  for (const bad of [
    'logTenantAuditEvent(c, { afterState: row })',
    'logTenantAuditEvent(c, { before_state: row })',
    'logAuditEvent(c, { details: { invited_email: email } })',
    'logAuditEvent(c, { details: { after: { first_name: row.first_name } } })',
    'logAuditEvent(c, { details: { ...row } })',
    'logAuditEvent(c, { details: guardian.row })',
    'const entry = { notes: body.notes }; writeTenantAudit(context, c, { details: entry })',
    'function auditDetails(row) { return { phone: row.phone }; } logAuditEvent(c, { details: { ...auditDetails(row) } })',
    'logAuditEvent(c, { details: { reason: sendError.message } })',
    "writeTenantAudit(context, c, { eventType: 'x', resourceType: 'student' })",
    "c.from('audit_log').insert({ event_type: 'x' })",
  ]) {
    assert.equal(found(bad), 1, bad);
  }
  assert.equal(found("logAuditEvent(c, { details: { client_profile_id: id, status: 'active', notes: Boolean(notes), updated_fields: Object.keys(updates) } })"), 0);
});

/** Endpoints that write and leave no audit entry of their own, and why. */
const NOT_AUDITED = {
  'contact-request': 'a public request, before there is an organization',
  'documents-check': 'checks a file before its upload, which is audited',
  'org-documents-check': 'checks a file before its upload, which is audited',
  'import-candidates': 'prepares rows; writing them to the farm is audited',
  'import-dry-run': 'prepares rows; writing them to the farm is audited',
  'import-workspaces-analyze-chunk': 'prepares rows; writing them to the farm is audited',
  'import-workspaces-rows-bulk': 'prepares rows; writing them to the farm is audited',
  'one-off-offers': 'each call is itself a dated row with who made it',
  organizations: 'fills in default permissions and changes none',
  'release-backup': 'files of the whole system, not a farm; the release run is its record',
  'storage-test-connection': 'tries a connection and saves its result',
  'system-admin-global-settings': 'the console, not a farm',
  'system-admin-impersonation-list': 'ends sessions that ran out',
  'system-admin-store': 'the console, not a farm',
};

test('every endpoint that writes leaves an audit entry, or says why not', () => {
  const missing = readdirSync(join(ROOT, 'api'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && entry.name !== 'node_modules')
    .filter((entry) => {
      const source = ['index.js', 'handler.js'].map((name) => join(ROOT, 'api', entry.name, name))
        .filter((file) => existsSync(file)).map((file) => readFileSync(file, 'utf8')).join('\n');
      return /\.(insert|update|upsert|delete)\(|\.rpc\(/.test(source) && !/audit/i.test(source);
    })
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(missing, Object.keys(NOT_AUDITED).sort());
});
