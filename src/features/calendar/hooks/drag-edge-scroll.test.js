import test from 'node:test';
import assert from 'node:assert/strict';

import { edgeScrollStep, wantedStep } from './drag-edge-scroll.js';

const BOX = { left: 100, right: 1100, top: 200, bottom: 800 };

test('nothing scrolls away from the edges', () => {
  assert.deepEqual(edgeScrollStep({ x: 600, y: 500 }, BOX), { x: 0, y: 0 });
});

test('each edge scrolls its way, faster when closer, and outside the box is the fastest', () => {
  const near = edgeScrollStep({ x: 145, y: 500 }, BOX).x;
  const closer = edgeScrollStep({ x: 105, y: 500 }, BOX).x;
  assert.ok(near < 0 && closer < near);
  assert.equal(edgeScrollStep({ x: 20, y: 500 }, BOX).x, edgeScrollStep({ x: 100, y: 500 }, BOX).x);
  assert.ok(edgeScrollStep({ x: 1095, y: 500 }, BOX).x > 0);
  assert.ok(edgeScrollStep({ x: 600, y: 205 }, BOX).y < 0);
  assert.ok(edgeScrollStep({ x: 600, y: 795 }, BOX).y > 0);
});

test('the held hours and names are not part of the space that scrolls', () => {
  const insets = { right: 50, top: 100 };
  assert.ok(edgeScrollStep({ x: 1040, y: 500 }, BOX, insets).x > 0);
  assert.ok(edgeScrollStep({ x: 600, y: 310 }, BOX, insets).y < 0);
});

test('a lesson picked up near an edge scrolls only when it is moved toward the edge', () => {
  const drag = { from: { x: 600, y: 210 }, point: { x: 640, y: 212 }, freed: {} };
  assert.equal(wantedStep({ x: 0, y: -10 }, drag).y, 0);
  drag.point.y = 180;
  assert.equal(wantedStep({ x: 0, y: -10 }, drag).y, -10);
  drag.point.y = 212;
  wantedStep({ x: 0, y: 0 }, drag);
  assert.equal(wantedStep({ x: 0, y: -10 }, drag).y, -10, 'it was away from the edge and came back');
});
