// Text a person typed goes into an email body and into a database filter as text only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { containsFilterValue } from './filter-text.js';
import { escapeHtml } from './html.js';
import { buildStudentSearchFilter } from './student-search.js';

test('escapeHtml shows markup characters as text', () => {
  assert.equal(escapeHtml(`<b title="x">ד'ר & בניו</b>`), '&lt;b title=&quot;x&quot;&gt;ד&#39;ר &amp; בניו&lt;/b&gt;');
  assert.equal(escapeHtml(null), '');
});

test('a search text is one quoted filter value, and its wildcards are literal', () => {
  assert.equal(containsFilterValue('כהן'), '"%כהן%"');
  assert.equal(containsFilterValue('a,b.c(d)'), '"%a,b.c(d)%"');
  assert.equal(containsFilterValue('a"b'), '"%a\\"b%"');
  assert.equal(containsFilterValue('5%_'), '"%5\\\\%\\\\_%"');
});

test('the client search filter keeps a text with filter syntax inside its own value', () => {
  const filter = buildStudentSearchFilter('a),id.eq.1');
  assert.equal(filter.split('"').length - 1, 12, 'two quotes for each of the six columns');
  assert.ok(filter.startsWith('first_name.ilike."%'));
  assert.equal(buildStudentSearchFilter(''), '');
});
