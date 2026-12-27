import assert from 'node:assert/strict';
import test from 'node:test';

import { buildImportObjectKey, collectWorkspaceObjects, hasForeignObjectKey, isWorkspaceObjectKey } from './import-object-keys.js';

const own = buildImportObjectKey('org-a', 'ws-1', 'clients.xlsx');

test('a key belongs to a workspace only directly inside its own folder', () => {
  assert.equal(isWorkspaceObjectKey(own, 'org-a', 'ws-1'), true);
  for (const key of [
    buildImportObjectKey('org-b', 'ws-1', 'clients.xlsx'),
    buildImportObjectKey('org-a', 'ws-2', 'clients.xlsx'),
    'imports/org-a/ws-1/', 'imports/org-a/ws-1/../ws-2/a', 'imports/org-a/ws-1/..', 'managed/org-a/students/1/a.pdf', '', null,
  ]) assert.equal(isWorkspaceObjectKey(key, 'org-a', 'ws-1'), false, String(key));
});

test('the files of a config are read from all its places, and a key from outside is reported and left out', () => {
  const config = { objectKey: own, fileName: 'clients.xlsx', files: [{ objectKey: 'managed/org-b/a.pdf' }], sources: [{ label: 'x', file: { objectKey: buildImportObjectKey('org-a', 'ws-1', 'b.xlsx') } }] };
  assert.equal(hasForeignObjectKey(config, 'org-a', 'ws-1'), true);
  assert.deepEqual([...collectWorkspaceObjects(config, 'org-a', 'ws-1').keys()], [own, 'imports/org-a/ws-1/b.xlsx']);
  assert.equal(hasForeignObjectKey({ objectKey: own }, 'org-a', 'ws-1'), false);
  assert.equal(hasForeignObjectKey(null, 'org-a', 'ws-1'), false);
});
