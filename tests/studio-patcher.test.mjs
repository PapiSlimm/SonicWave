import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph, canConnect, connect, disconnect, cablePath, keyOf, NODE_W } from '../studio/patcher.js';
import { blank, newTrack, addBus, updateBus } from '../studio/model.js';

function session() {
  let s = blank();
  s = { ...s, tracks: [newTrack('Drums'), newTrack('Bass'), newTrack('Vox')] };
  s = addBus(s, 'Rhythm'); s = addBus(s, 'Group'); s = addBus(s, 'Reverb');
  return s;
}
const ids = (s) => ({ t: s.tracks.map((t) => t.id), b: s.buses.map((b) => b.id) });

test('layout: tracks in column 0, buses by chain depth, master last, with one edge per source', () => {
  let s = session(); const { t, b } = ids(s);
  s = connect(s, keyOf.track(t[0]), keyOf.bus(b[0]));
  s = connect(s, keyOf.bus(b[0]), keyOf.bus(b[1]));
  const g = layoutGraph(s);
  assert.equal(g.byKey.get(keyOf.track(t[0])).col, 0);
  assert.equal(g.byKey.get(keyOf.bus(b[0])).col, 1);
  assert.equal(g.byKey.get(keyOf.bus(b[1])).col, 2);
  assert.equal(g.byKey.get(keyOf.bus(b[2])).col, 1);
  assert.equal(g.byKey.get('master').col, 3);
  assert.equal(g.edges.length, s.tracks.length + s.buses.length);
  assert.ok(g.width >= 4 * NODE_W && g.height > 0);
  assert.ok(g.edges.some((e) => e.from === keyOf.track(t[0]) && e.to === keyOf.bus(b[0])));
  assert.ok(g.edges.some((e) => e.from === keyOf.track(t[1]) && e.to === 'master'));
});

test('layout works with no buses and with an empty session', () => {
  const g = layoutGraph(blank());
  assert.deepEqual(g.nodes.map((n) => n.key), ['master']);
  const g2 = layoutGraph({ ...blank(), tracks: [newTrack('A')] });
  assert.equal(g2.edges.length, 1);
});

test('connect patches tracks and buses and reports the same rules as the model', () => {
  let s = session(); const { t, b } = ids(s);
  s = connect(s, keyOf.track(t[0]), keyOf.bus(b[2]));
  assert.equal(s.tracks[0].busId, b[2]);
  s = connect(s, keyOf.bus(b[0]), keyOf.bus(b[1]));
  assert.equal(s.buses[0].targetBusId, b[1]);
  assert.equal(canConnect(s, keyOf.bus(b[1]), keyOf.bus(b[0])).ok, false); // loop
  assert.match(canConnect(s, keyOf.bus(b[1]), keyOf.bus(b[0])).reason, /loop/);
  assert.equal(canConnect(s, keyOf.bus(b[1]), keyOf.bus(b[1])).ok, false);
  assert.throws(() => connect(s, keyOf.bus(b[1]), keyOf.bus(b[0])), /loop/);
});

test('invalid drops are rejected without touching state', () => {
  const s = session(); const { t, b } = ids(s), before = JSON.stringify(s);
  for (const [from, to] of [['master', keyOf.bus(b[0])], [keyOf.bus(b[0]), keyOf.track(t[0])], [keyOf.track(t[0]), keyOf.track(t[1])], [keyOf.track('nope'), keyOf.bus(b[0])], [keyOf.track(t[0]), keyOf.bus('nope')], ['garbage', 'master']]) {
    assert.equal(canConnect(s, from, to).ok, false, from + '>' + to);
    assert.throws(() => connect(s, from, to));
  }
  assert.equal(JSON.stringify(s), before);
});

test('chain depth limit is enforced', () => {
  let s = blank(); for (let i = 0; i < 9; i++) s = addBus(s, 'B' + i);
  const b = s.buses.map((x) => x.id);
  for (let i = 0; i < 7; i++) s = connect(s, keyOf.bus(b[i]), keyOf.bus(b[i + 1])); // chain of 8
  const r = canConnect(s, keyOf.bus(b[7]), keyOf.bus(b[8]));
  assert.equal(r.ok, false);
  assert.match(r.reason, /deep/);
});

test('disconnect sends a source back to master; connect output equals the model helpers', () => {
  let s = session(); const { t, b } = ids(s);
  s = connect(s, keyOf.track(t[1]), keyOf.bus(b[0]));
  s = disconnect(s, keyOf.track(t[1]));
  assert.equal(s.tracks[1].busId, undefined);
  s = connect(s, keyOf.bus(b[0]), keyOf.bus(b[1]));
  assert.deepEqual(disconnect(s, keyOf.bus(b[0])), updateBus(s, b[0], { targetBusId: null }));
});

test('cablePath is finite for every direction', () => {
  for (const [a, b, c, d] of [[0, 0, 100, 50], [200, 10, 20, 90], [5, 5, 5, 5]]) assert.match(cablePath(a, b, c, d), /^M[\d.\- ]+C[\d.\- ]+$/);
});
