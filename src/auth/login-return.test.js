import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rememberReturnPath, resolveReturnPath } from './login-return.js';

function createStorage() {
  const saved = new Map();
  return {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: (key) => saved.delete(key),
  };
}

describe('the page after login', () => {
  it('keeps the query of the page the user was on', () => {
    const from = { pathname: '/calendar', search: '?date=2026-12-25&lesson=l1' };
    assert.equal(resolveReturnPath(from, createStorage()), '/calendar?date=2026-12-25&lesson=l1');
  });

  it('is the calendar when no page is known', () => {
    assert.equal(resolveReturnPath(null, createStorage()), '/calendar');
    assert.equal(resolveReturnPath({ pathname: '/login/' }, createStorage()), '/calendar');
  });

  it('survives a sign-in through Google or Microsoft', () => {
    const storage = createStorage();
    rememberReturnPath('/students/s1?tab=forms', storage);
    assert.equal(resolveReturnPath(null, storage), '/students/s1?tab=forms');
    rememberReturnPath('', storage);
    assert.equal(resolveReturnPath(null, storage), '/calendar');
  });

  it('never leaves the app', () => {
    const storage = createStorage();
    rememberReturnPath('//evil.example', storage);
    assert.equal(resolveReturnPath({ pathname: 'https://evil.example' }, storage), '/calendar');
  });
});
