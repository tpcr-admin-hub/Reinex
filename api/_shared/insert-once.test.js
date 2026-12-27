// @ts-check
/* eslint-env node */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { insertOnce, insertOnceByKey, metadataOf } from './insert-once.js';

const DUPLICATE = { code: '23505', message: 'duplicate key value violates unique constraint' };

/** A client over one table that records inserts; `race` saves another request's row just before ours. */
function fakeClient({ rows = [], race = null } = {}) {
  const inserted = [];
  const client = {
    from: () => {
      const filters = [];
      let payload = null;
      const query = {
        select: () => query,
        eq: (column, value) => { filters.push((row) => row[column] === value); return query; },
        filter: (column, _operator, value) => {
          assert.equal(column, 'metadata->>idempotency_key');
          filters.push((row) => row.metadata?.idempotency_key === value);
          return query;
        },
        insert: (row) => { payload = row; return query; },
        maybeSingle: async () => ({ data: rows.find((row) => filters.every((matches) => matches(row))) || null, error: null }),
        single: async () => {
          if (race) rows.push(race);
          const key = payload.metadata?.idempotency_key;
          if (key && rows.some((row) => row.metadata?.idempotency_key === key)) return { data: null, error: DUPLICATE };
          const saved = { id: `new-${inserted.length + 1}`, ...payload };
          rows.push(saved);
          inserted.push(saved);
          return { data: saved, error: null };
        },
      };
      return query;
    },
  };
  return { client, inserted };
}

describe('insertOnceByKey', () => {
  it('a second request with the same key gets the saved row and writes nothing', async () => {
    const { client, inserted } = fakeClient();
    const first = await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 500 }, { idempotencyKey: 'k' });
    const second = await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 500 }, { idempotencyKey: 'k' });
    assert.equal(first.duplicate, false);
    assert.deepEqual([second.duplicate, second.row.id], [true, first.row.id]);
    assert.equal(inserted.length, 1);
  });

  it('two requests that arrive together: the one the index refuses returns the row that won', async () => {
    const { client, inserted } = fakeClient({ race: { id: 'winner', org_id: 'org', metadata: { idempotency_key: 'k' } } });
    const result = await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 500 }, { idempotencyKey: 'k' });
    assert.deepEqual([result.duplicate, result.row.id, inserted.length], [true, 'winner', 0]);
  });

  it('without a key each request is a row, and the key is added to the metadata it is given', async () => {
    const { client, inserted } = fakeClient();
    await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 1 });
    await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 1 });
    await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 1, metadata: { reason: 'x' } }, { idempotencyKey: 'k' });
    assert.equal(inserted.length, 3);
    assert.deepEqual(inserted[2].metadata, { reason: 'x', idempotency_key: 'k' });
  });
});

describe('the key is only the one the request sends as its key', () => {
  it('a key inside the metadata is dropped, so it cannot take the place of a later entry', async () => {
    const { client, inserted } = fakeClient();
    await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 1, metadata: { reason: 'x', idempotency_key: 'k' } });
    assert.deepEqual(inserted[0].metadata, { reason: 'x' });
    const real = await insertOnceByKey(client, 'org', 'finance_corrections', { amount: 500 }, { idempotencyKey: 'k' });
    assert.deepEqual([real.duplicate, real.row.amount], [false, 500]);
  });

  it('metadataOf keeps a plain object without the key, and turns anything else into {}', () => {
    assert.deepEqual(metadataOf({ a: 1, idempotency_key: 'k' }), { a: 1 });
    for (const value of [null, undefined, 'x', 5, ['a']]) assert.deepEqual(metadataOf(value), {});
  });
});

describe('insertOnce', () => {
  it('a failed lookup stops before the insert', async () => {
    await assert.rejects(insertOnce({
      find: async () => { throw new Error('read failed'); },
      insert: async () => assert.fail('must not insert'),
    }), /read failed/);
  });

  it('another failure is thrown, and so is a refusal by an index of something else', async () => {
    await assert.rejects(insertOnce({ find: async () => null, insert: async () => ({ data: null, error: { code: '23503' } }) }), { code: '23503' });
    await assert.rejects(insertOnce({ find: async () => null, insert: async () => ({ data: null, error: DUPLICATE }) }), { code: '23505' });
  });
});
