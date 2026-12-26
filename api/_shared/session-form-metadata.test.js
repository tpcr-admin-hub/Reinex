import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeSessionFormMetadata } from './session-form-metadata.js';

/** A client that answers each table with the given `{ data, error }`. */
const clientOf = (answers) => ({
  from: (table) => {
    const query = { then: (resolve) => resolve(answers[table] || { data: null, error: null }) };
    for (const method of ['select', 'eq', 'in', 'update', 'order', 'single', 'maybeSingle']) query[method] = () => query;
    return query;
  },
  rpc: async () => ({ data: null, error: null }),
});
const permissions = (enabled) => ({ data: { permissions: { session_form_preanswers_enabled: enabled, session_form_preanswers_cap: 2 } }, error: null });
const stored = { data: { metadata: { note: 'kept', preconfigured_answers: { q1: ['old'] } } }, error: null };
const incoming = () => [{ key: 'session_form_config', metadata: { preconfigured_answers: { q1: [' a ', 'a', '', 7, 'b', 'c'], q2: 'x' } } }];

test('the ready answers are cleaned, capped and saved beside what is stored', async () => {
  const entries = incoming();
  assert.equal((await mergeSessionFormMetadata(clientOf({ organizations: permissions(true), Settings: stored }), 'org', entries)).error, null);
  assert.deepEqual(entries[0].metadata, { note: 'kept', preconfigured_answers: { q1: ['a', 'b'] } });
});

test('an org without ready answers keeps what is stored', async () => {
  const entries = incoming();
  await mergeSessionFormMetadata(clientOf({ organizations: permissions(false), Settings: stored }), 'org', entries);
  assert.deepEqual(entries[0].metadata, stored.data.metadata);
});

test('when what is stored cannot be read, nothing is prepared for saving', async () => {
  const failed = { data: null, error: { message: 'timeout' } };
  assert.ok((await mergeSessionFormMetadata(clientOf({ organizations: permissions(true), Settings: failed }), 'org', incoming())).error);
  assert.ok((await mergeSessionFormMetadata(clientOf({ organizations: failed, Settings: stored }), 'org', incoming())).error);
});
