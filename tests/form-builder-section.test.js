import assert from 'node:assert/strict';
import test from 'node:test';

import { sectionForNewItem } from '../src/features/forms/lib/form-schema.js';

const schema = { sections: [{ id: 'a', items: [{ id: 'a1' }] }, { id: 'b', items: [{ id: 'b1' }] }, { id: 'c', items: [] }] };
const target = (selected) => sectionForNewItem(schema, selected)?.id;

test('a new item joins the selected section, also when an item of it is selected', () => {
  assert.equal(target({ type: 'section', id: 'c' }), 'c');
  assert.equal(target({ type: 'item', id: 'b1' }), 'b');
});

test('without a valid selection it joins the first section', () => {
  assert.equal(target({ type: 'section', id: 'deleted' }), 'a');
  assert.equal(target(null), 'a');
  assert.equal(sectionForNewItem({ sections: [] }, null), null);
});
