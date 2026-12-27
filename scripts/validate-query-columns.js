#!/usr/bin/env node
/**
 * Checks that every table and column a Supabase query in api/ names exists in
 * database/setup-sql.js: selected columns (embedded tables included), filters, ordering, and the
 * keys written by insert, update and upsert. A missing column is an error only when the request
 * runs, and a caller that ignores the error shows an empty list.
 *
 * It reads `x.from('table')` and `withOrgScope(client, 'table', orgId)` chains, and a query kept in a
 * variable and extended later in the same function. Text it cannot resolve in the file (a name
 * built at run time, a spread) is not checked, so a pass covers only what is written literally.
 *
 * Run: npm run lint:query-columns
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { SETUP_SQL_SCRIPT } from '../database/setup-sql.js';

const FILTERS = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'is', 'in', 'contains', 'containedBy',
  'overlaps', 'not', 'filter', 'order', 'textSearch',
]);
const WRITES = new Set(['insert', 'update', 'upsert']);
const TABLE_CONSTRAINT = /^(constraint|primary|unique|foreign|check|exclude|like)\b/i;

const unquote = (name) => name.replace(/^public\./, '').replace(/"/g, '');

/** { tables: Map(name -> Set of columns), views: Set } of a snapshot. */
export function readSchema(snapshot) {
  const sql = snapshot.replace(/--[^\n]*/g, '');
  const tables = new Map();
  for (const [, name, body] of sql.matchAll(/CREATE TABLE IF NOT EXISTS ([\w."]+)\s*\(([\s\S]*?)\n\s*\);/gi)) {
    const columns = new Set();
    let depth = 0;
    let start = 0;
    const add = (text) => {
      const definition = text.trim();
      const column = /^"?([A-Za-z_]\w*)"?\s+\w/.exec(definition);
      if (column && !TABLE_CONSTRAINT.test(definition)) columns.add(column[1]);
    };
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] === '(') depth += 1;
      else if (body[index] === ')') depth -= 1;
      else if (body[index] === ',' && depth === 0) { add(body.slice(start, index)); start = index + 1; }
    }
    add(body.slice(start));
    tables.set(unquote(name), columns);
  }
  for (const [, name, actions] of sql.matchAll(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?([\w."]+)\s+([^;]*);/gi)) {
    const columns = tables.get(unquote(name));
    if (!columns) continue;
    for (const [, column] of actions.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?"?(\w+)"?/gi)) columns.add(column);
    for (const [, from, to] of actions.matchAll(/RENAME COLUMN "?(\w+)"? TO "?(\w+)"?/gi)) { columns.delete(from); columns.add(to); }
    for (const [, column] of actions.matchAll(/DROP COLUMN (?:IF EXISTS )?"?(\w+)"?/gi)) columns.delete(column);
  }
  const views = new Set(Array.from(sql.matchAll(/CREATE (?:OR REPLACE )?VIEW ([\w."]+)/gi), ([, name]) => unquote(name)));
  return { tables, views };
}

/** Splits a PostgREST select list at its top-level commas. */
function splitSelect(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const character of text) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (character === ',' && depth === 0) { parts.push(current); current = ''; } else current += character;
  }
  return [...parts, current].map((part) => part.trim()).filter(Boolean);
}

/** Reports the missing names of a select list; fills `aliases` with the embedded tables. */
function checkSelect(schema, table, text, report, aliases) {
  const columns = schema.tables.get(table);
  for (const part of splitSelect(text)) {
    const embed = /^(?:\.\.\.)?(?:(\w+)\s*:\s*)?(\w+)((?:!\w+)*)\s*\(([\s\S]*)\)$/.exec(part);
    if (embed) {
      const [, alias, name, , inner] = embed;
      // An embed may be named by its foreign key column; the table it leads to is not resolved.
      if (columns?.has(name)) continue;
      if (schema.tables.has(name)) {
        aliases.set(alias || name, name);
        checkSelect(schema, name, inner, report, new Map());
      } else if (!schema.views.has(name)) report(`${table}: embeds "${name}", which is not a table`);
      continue;
    }
    const column = part.replace(/^\w+\s*:(?!:)\s*/, '').split(/::|->/)[0].trim();
    if (column === '*' || column === 'count' || !/^\w+$/.test(column)) continue;
    if (columns && !columns.has(column)) report(`${table}.${column} does not exist (select)`);
  }
}

/** Reports the missing column of a filter, an order or a written key. */
function checkColumn(schema, table, name, method, report, aliases) {
  const column = name.split(/::|->/)[0].trim();
  if (!/^[\w.]+$/.test(column)) return;
  const [first, second] = column.split('.');
  const target = second ? aliases.get(first) : table;
  const columns = schema.tables.get(target);
  if (columns && !columns.has(second || first)) report(`${target}.${second || first} does not exist (${method})`);
}

/** The findings of one source file: [{ line, message }], and the number of queries checked. */
export function checkSource(schema, fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const findings = [];
  let checked = 0;
  const constants = new Map();
  const queries = [];

  const functionOf = (node) => {
    let current = node.parent;
    while (current && !ts.isFunctionLike(current)) current = current.parent;
    return current || source;
  };
  /** The text of an expression when it is written in the file, or null. */
  const textOf = (node) => {
    if (!node) return null;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return textOf(node.expression);
    if (ts.isIdentifier(node)) return constants.has(node.text) ? textOf(constants.get(node.text)) : null;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [left, right] = [textOf(node.left), textOf(node.right)];
      return left === null || right === null ? null : left + right;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'join' && ts.isArrayLiteralExpression(node.expression.expression)) {
      const parts = node.expression.expression.elements.map(textOf);
      return parts.includes(null) ? null : parts.join(textOf(node.arguments[0]) ?? ',');
    }
    return null;
  };
  /** The table a call starts a query on, or null. */
  const tableOf = (node) => {
    if (!ts.isCallExpression(node)) return null;
    if (ts.isIdentifier(node.expression) && node.expression.text === 'withOrgScope') return textOf(node.arguments[1]);
    if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'from') return null;
    if (/(^|\.)(storage|Array|Buffer|\w+Array)$/.test(node.expression.expression.getText(source))) return null;
    return textOf(node.arguments[0]);
  };
  const checkCall = (table, method, call, aliases) => {
    const report = (message) => findings.push({
      line: source.getLineAndCharacterOfPosition(call.expression.name.getStart(source)).line + 1, message,
    });
    const [argument] = call.arguments;
    if (method === 'select') {
      const list = textOf(argument);
      if (list !== null) checkSelect(schema, table, list, report, aliases);
    } else if (method === 'or') {
      if (call.arguments.length > 1) return;
      for (const [, column] of (textOf(argument) || '').matchAll(/(?:^|[,(])(\w+)\.(?:not\.)?(?:eq|neq|gt|gte|lt|lte|like|ilike|is|in|cs|cd|ov)\./g)) {
        checkColumn(schema, table, column, method, report, aliases);
      }
    } else if (FILTERS.has(method)) {
      const options = call.arguments[1];
      if (method === 'order' && options && /referencedTable|foreignTable/.test(options.getText(source))) return;
      const column = textOf(argument);
      if (column !== null) checkColumn(schema, table, column, method, report, aliases);
    } else if (WRITES.has(method) || method === 'match') {
      const rows = argument && ts.isArrayLiteralExpression(argument) ? argument.elements : [argument];
      for (const row of rows) {
        if (!row || !ts.isObjectLiteralExpression(row)) continue;
        for (const property of row.properties) {
          if (property.name && !ts.isComputedPropertyName(property.name)) {
            checkColumn(schema, table, property.name.text, method, report, aliases);
          }
        }
      }
    }
  };
  /** Checks every call chained on `node`; returns the last one. */
  const followChain = (node, table, aliases) => {
    let current = node;
    while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current
      && ts.isCallExpression(current.parent.parent) && current.parent.parent.expression === current.parent) {
      const call = current.parent.parent;
      checkCall(table, current.parent.name.text, call, aliases);
      current = call;
    }
    return current;
  };

  const collectConstants = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && node.parent.flags & ts.NodeFlags.Const) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collectConstants);
  };
  collectConstants(source);

  const checkQueries = (node) => {
    const table = tableOf(node);
    if (table !== null && ts.isCallExpression(node)) {
      if (!schema.tables.has(table) && !schema.views.has(table)) {
        findings.push({
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          message: `"${table}" is not a table or a view`,
        });
      } else {
        checked += 1;
        const aliases = new Map();
        const last = followChain(node, table, aliases);
        const holder = last.parent;
        if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
          queries.push({ name: holder.name.text, scope: functionOf(holder), table, aliases });
        }
      }
    }
    ts.forEachChild(node, checkQueries);
  };
  checkQueries(source);

  // A query kept in a variable: `query = query.eq(...)` in the same function.
  const checkExtensions = (node) => {
    if (ts.isIdentifier(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
      const scope = functionOf(node);
      const matches = queries.filter((query) => query.name === node.text && query.scope === scope);
      if (matches.length === 1) followChain(node, matches[0].table, matches[0].aliases);
    }
    ts.forEachChild(node, checkExtensions);
  };
  if (queries.length > 0) checkExtensions(source);

  return { findings, checked };
}

function apiFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return apiFiles(file);
    return /\.m?js$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name) ? [file] : [];
  });
}

export function checkApi(root) {
  const schema = readSchema(SETUP_SQL_SCRIPT);
  let checked = 0;
  const findings = [];
  for (const file of apiFiles(path.join(root, 'api'))) {
    const name = path.relative(root, file).replaceAll('\\', '/');
    const result = checkSource(schema, name, fs.readFileSync(file, 'utf8'));
    checked += result.checked;
    findings.push(...result.findings.map((finding) => `${name}:${finding.line} ${finding.message}`));
  }
  return { findings, checked };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { findings, checked } = checkApi(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  findings.forEach((finding) => console.error(finding));
  console.log(`Query columns: ${checked} queries checked, ${findings.length} problem(s).`);
  process.exit(findings.length > 0 ? 1 : 0);
}
