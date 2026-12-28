import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NAV_ITEMS, visibleNavItems } from '../../../components/layout/nav-items.js';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');

test('every step of the tour points at an item of the menu', () => {
  const targets = [...read('./TourSteps.jsx').matchAll(/data-tour="([^"]+)"/g)].map((match) => match[1]);
  const keys = NAV_ITEMS.map((item) => item.key);
  assert.ok(targets.length >= 4);
  assert.deepEqual(targets.filter((key) => !keys.includes(key)), []);
  // The office gets its own tour, and only of pages it may open.
  const officeSteps = read('./TourSteps.jsx').split('export const officeTourSteps')[1].split('export const memberTourSteps')[0];
  const officeTargets = [...officeSteps.matchAll(/data-tour="([^"]+)"/g)].map((match) => match[1]);
  const officeMenu = visibleNavItems({ role: 'office', sessionReportsEnabled: true }).map((item) => item.key);
  assert.ok(officeTargets.length >= 4);
  assert.deepEqual(officeTargets.filter((key) => !officeMenu.includes(key)), []);
  for (const menu of ['Sidebar', 'MobileNav']) assert.match(read(`../../../components/layout/${menu}.jsx`), /data-tour=\{/);
});
