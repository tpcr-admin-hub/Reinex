import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchWithLayoutFix, findWithLayoutFix, hebrewOnSameKeys } from '../src/lib/keyboard-layout.js';
import { findTopics } from '../src/features/guide/guide-search.js';
import { filterOverviewRows } from '../src/features/finance/lib/wallet-statement.js';

test('the Hebrew typed on the same keys', () => {
  assert.equal(hebrewOnSameKeys('bugv'), 'נועה');
  assert.equal(hebrewOnSameKeys('Bugv cre'), 'נועה ברק');
  assert.equal(hebrewOnSameKeys(',nr prhsni'), 'תמר פרידמן');
  assert.equal(hebrewOnSameKeys("qwertyuiopasdfghjkl;'zxcvbnm,./"), '/\'קראטוןםפשדגכעיחלךף,זסבהנמצתץ.');
});

test('nothing to fix in Hebrew, in numbers and in an email', () => {
  for (const query of ['נועה', '050-1234567', 'noa@example.test', '', null]) assert.equal(hebrewOnSameKeys(query), '');
});

test('the fix runs only when the search as typed found nothing', () => {
  const find = (query) => ['נועה', 'dana'].filter((name) => name.includes(query));
  assert.deepEqual(findWithLayoutFix('bugv', find), ['נועה']);
  assert.deepEqual(findWithLayoutFix('da', find), ['dana']);
  assert.deepEqual(findWithLayoutFix('zzz', find), []);
});

test('a search on the server is sent again only when it is needed', async () => {
  const run = async (query) => {
    const sent = [];
    const found = await fetchWithLayoutFix(query, async (text) => { sent.push(text); return text === 'נועה' ? [1] : []; }, (rows) => !rows.length);
    return [sent, found];
  };
  assert.deepEqual(await run('bugv'), [['bugv', 'נועה'], [1]]);
  assert.deepEqual(await run('נועה'), [['נועה'], [1]]);
  assert.deepEqual(await run('דנה'), [['דנה'], []]);
});

test('the screens search with it', () => {
  assert.deepEqual(filterOverviewRows([{ name: 'נועה ברק' }, { name: 'איתי' }], { search: 'bugv' }).map((row) => row.name), ['נועה ברק']);
  const chapters = [{ id: 'a', topics: [{ id: 'pay', title: 'רישום תשלום', roles: ['office'], words: '', parts: [] }] }];
  assert.deepEqual(findTopics(chapters, { query: 'hauo' }), []);
  assert.deepEqual(findTopics(chapters, { query: 't,akuo' }), []);
  assert.deepEqual(findTopics(chapters, { query: ',akuo' })[0].topics.map((topic) => topic.id), ['pay']);
});
