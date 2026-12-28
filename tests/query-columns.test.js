import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkApi, checkSource, readSchema } from '../scripts/validate-query-columns.js';

const schema = readSchema(`
CREATE TABLE IF NOT EXISTS public.students (
  id uuid PRIMARY KEY, -- the key
  org_id uuid NOT NULL,
  client_profile_id uuid REFERENCES public.client_profiles(id),
  metadata jsonb DEFAULT '{}'::jsonb,
  rate numeric(10, 2),
  old_name text,
  CONSTRAINT students_check CHECK (rate > 0)
);
CREATE TABLE IF NOT EXISTS public.client_profiles (
  id uuid PRIMARY KEY,
  first_name text
);
ALTER TABLE public.students DROP COLUMN IF EXISTS old_name;
ALTER TABLE public.client_profiles ADD COLUMN IF NOT EXISTS phone text;
CREATE OR REPLACE VIEW public.client_status_today AS SELECT 1;
`);
const messages = (text) => checkSource(schema, 'sample.js', text).findings.map((finding) => finding.message);

describe('lint:query-columns', () => {
  it('reads the columns of the snapshot, with later changes', () => {
    assert.deepEqual([...schema.tables.get('students')], ['id', 'org_id', 'client_profile_id', 'metadata', 'rate']);
    assert.deepEqual([...schema.tables.get('client_profiles')], ['id', 'first_name', 'phone']);
  });

  it('accepts what exists: aliases, embeds, json paths, casts, views and literals kept in constants', () => {
    assert.deepEqual(messages(`
      const COLUMNS = ['id', 'metadata'].join(', ');
      db.from('students').select(COLUMNS).eq('metadata->>x', 1).order('id');
      db.from('students').select('key:id, rate::text, profile:client_profiles!fk!inner(id, first_name), client_profile_id(anything)')
        .eq('profile.first_name', 'a').or('rate.is.null,id.eq.1');
      withOrgScope(db, 'client_status_today', orgId).select('is_active');
      db.storage.from('files').list(); Array.from('abc');
      db.from('students').update({ ...rest, rate: 1, [key]: 2 }).eq('id', id);
    `), []);
  });

  it('reports a missing column in a select, an embed, a filter, an order and a write', () => {
    assert.deepEqual(messages(`
      withOrgScope(db, 'students', orgId).select('id, is_active, client_profiles(id, nope)').eq('name', 1).order('old_name');
      db.from('students').insert([{ id, first_name: 'a' }]);
      db.from('students').select('p:client_profiles(id)').eq('p.age', 3).or('gone.eq.1');
    `), [
      'students.is_active does not exist (select)',
      'client_profiles.nope does not exist (select)',
      'students.name does not exist (eq)',
      'students.old_name does not exist (order)',
      'students.first_name does not exist (insert)',
      'client_profiles.age does not exist (eq)',
      'students.gone does not exist (or)',
    ]);
  });

  it('follows a query kept in a variable, inside its function', () => {
    assert.deepEqual(messages(`
      async function one() { let query = db.from('students').select('id'); query = query.eq('gone', 1); return query; }
      async function two(query) { return query.eq('gone', 1); }
    `), ['students.gone does not exist (eq)']);
  });

  it('reports a table that does not exist', () => {
    assert.deepEqual(messages("db.from('pupils').select('id')"), ['"pupils" is not a table or a view']);
  });

  it('the API names only tables and columns of the snapshot', () => {
    const { findings, checked } = checkApi(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
    assert.deepEqual(findings, []);
    assert.ok(checked > 500, `${checked} queries`);
  });
});
