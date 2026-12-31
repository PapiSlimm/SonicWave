import test from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUTS, DEFAULT_LAYOUT, LAYOUT_KEY, normalizeLayout, loadLayout, saveLayout, clampPanel } from '../studio/workspaces.js';

const fakeStore = (init = {}) => { const m = { ...init }; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, m }; };

test('normalizeLayout accepts only known layouts', () => {
  for (const k of Object.keys(LAYOUTS)) assert.equal(normalizeLayout(k), k);
  for (const bad of ['', 'nope', null, undefined, 3, {}, '__proto__', 'toString', 'constructor']) assert.equal(normalizeLayout(bad), DEFAULT_LAYOUT);
});
test('save then load round-trips layout and float position', () => {
  const s = fakeStore(); assert.equal(saveLayout(s, 'float', { x: 10.4, y: 99.6 }), true);
  assert.deepEqual(loadLayout(s), { name: 'float', pos: { x: 10, y: 100 } });
  saveLayout(s, 'mix'); assert.deepEqual(loadLayout(s), { name: 'mix', pos: null });
});
test('corrupt, hostile or unavailable storage falls back to the default', () => {
  for (const raw of ['{', 'null', '[]', '"float"', '{"name":"evil","x":"a","y":null}']) assert.equal(loadLayout(fakeStore({ [LAYOUT_KEY]: raw })).name, DEFAULT_LAYOUT);
  assert.deepEqual(loadLayout(null), { name: DEFAULT_LAYOUT, pos: null });
  const boom = { getItem() { throw Error('denied'); }, setItem() { throw Error('full'); } };
  assert.deepEqual(loadLayout(boom), { name: DEFAULT_LAYOUT, pos: null }); assert.equal(saveLayout(boom, 'mix'), false);
});
test('clampPanel keeps the panel on screen, including tiny viewports and missing position', () => {
  const view = { width: 1000, height: 700 }, size = { width: 262, height: 400 };
  assert.deepEqual(clampPanel({ x: -50, y: -9 }, view, size), { x: 8, y: 8 });
  assert.deepEqual(clampPanel({ x: 5000, y: 5000 }, view, size), { x: 1000 - 262 - 8, y: 700 - 400 - 8 });
  assert.deepEqual(clampPanel(null, view, size), { x: 730, y: 292 });
  const tiny = clampPanel({ x: 100, y: 100 }, { width: 100, height: 100 }, size); assert.deepEqual(tiny, { x: 8, y: 8 });
});
