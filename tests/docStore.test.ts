import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { mergeDocUpdates } from "../src/realtime/docStore.ts";

test("two instances saving divergent docs MERGE — neither side's edits are lost", () => {
  // Shared starting point.
  const base = new Y.Doc();
  base.getMap("project").set("bpm", 120);
  const baseUpdate = Y.encodeStateAsUpdate(base);

  // Instance A and instance B each load the base, then receive different edits.
  const a = new Y.Doc(); Y.applyUpdate(a, baseUpdate);
  const b = new Y.Doc(); Y.applyUpdate(b, baseUpdate);
  a.getMap("project").set("trackA", "drums");
  b.getMap("project").set("trackB", "bass");

  // Old behaviour: last full-state write wins.
  const overwritten = new Y.Doc(); Y.applyUpdate(overwritten, Y.encodeStateAsUpdate(b));
  assert.equal(overwritten.getMap("project").get("trackA"), undefined); // A's edit lost

  // New behaviour: persist = merge(stored, incoming), in either order.
  const stored = mergeDocUpdates(baseUpdate, Y.encodeStateAsUpdate(a));
  const final = mergeDocUpdates(stored, Y.encodeStateAsUpdate(b));
  const doc = new Y.Doc(); Y.applyUpdate(doc, final);
  assert.equal(doc.getMap("project").get("trackA"), "drums");
  assert.equal(doc.getMap("project").get("trackB"), "bass");
  assert.equal(doc.getMap("project").get("bpm"), 120);

  const reversed = mergeDocUpdates(mergeDocUpdates(baseUpdate, Y.encodeStateAsUpdate(b)), Y.encodeStateAsUpdate(a));
  const doc2 = new Y.Doc(); Y.applyUpdate(doc2, reversed);
  assert.deepEqual(doc2.getMap("project").toJSON(), doc.getMap("project").toJSON()); // order-independent
});

test("merging is idempotent (a replayed save changes nothing)", () => {
  const d = new Y.Doc(); d.getArray("t").push([1, 2, 3]);
  const u = Y.encodeStateAsUpdate(d);
  const once = mergeDocUpdates(null, u);
  const twice = mergeDocUpdates(once, u);
  const out = new Y.Doc(); Y.applyUpdate(out, twice);
  assert.deepEqual(out.getArray("t").toJSON(), [1, 2, 3]);
});

test("first save with nothing stored just stores the update", () => {
  const d = new Y.Doc(); d.getMap("m").set("k", "v");
  const u = Y.encodeStateAsUpdate(d);
  assert.deepEqual(mergeDocUpdates(null, u), u);
  assert.deepEqual(mergeDocUpdates(new Uint8Array(), u), u);
});
