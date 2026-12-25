import { normalizeString } from './org-bff.js';

// The backup files of an import workspace. Its config is written by the browser, so a key in it is
// used only when it is inside the workspace's own folder, the one import-workspaces-upload-url gives.

export function buildImportObjectKey(orgId, workspaceId, fileName) {
  return `imports/${orgId}/${workspaceId}/${fileName}`;
}

export function isWorkspaceObjectKey(key, orgId, workspaceId) {
  if (typeof key !== 'string' || !orgId || !workspaceId) return false;
  const folder = buildImportObjectKey(orgId, workspaceId, '');
  const name = key.startsWith(folder) ? key.slice(folder.length) : '';
  return Boolean(name) && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..';
}

/** Every file key the config names, with its file name: Map<key, fileName | null>. */
export function collectConfigObjects(config = {}) {
  const byKey = new Map();
  const add = (key, fileName) => {
    const normalized = normalizeString(key);
    if (normalized && !byKey.has(normalized)) byKey.set(normalized, normalizeString(fileName) || null);
  };
  add(config?.objectKey, config?.fileName);
  for (const file of Array.isArray(config?.files) ? config.files : []) add(file?.objectKey, file?.fileName);
  for (const source of Array.isArray(config?.sources) ? config.sources : []) {
    add(source?.file?.objectKey, source?.file?.fileName || source?.label);
  }
  return byKey;
}

/** The files of the config that belong to this workspace: Map<key, fileName | null>. */
export function collectWorkspaceObjects(config, orgId, workspaceId) {
  return new Map([...collectConfigObjects(config)].filter(([key]) => isWorkspaceObjectKey(key, orgId, workspaceId)));
}

/** True when the config names a file outside the workspace's folder. */
export function hasForeignObjectKey(config, orgId, workspaceId) {
  return [...collectConfigObjects(config).keys()].some((key) => !isWorkspaceObjectKey(key, orgId, workspaceId));
}
