import { test } from "node:test";
import assert from "node:assert/strict";
import { initCollaborationGateway } from "../src/realtime/wsServer.ts";

// Regression (found by the L100.7 native browser acceptance): new projects store a
// zero-length ydoc; applying it threw inside an async connection handler, an
// unhandled rejection that terminated the whole API process.
function harness(load: () => Promise<Uint8Array | null>) {
  let onConnection: ((s: any) => Promise<void>) | undefined;
  const io: any = { use() {}, on(ev: string, fn: any) { if (ev === "connection") onConnection = fn; }, to: () => ({ emit() {} }), serverSideEmit() {} };
  const errors: unknown[] = [];
  initCollaborationGateway(io, {
    verifyToken: async () => ({ uid: "u" }), getProjectOwner: async () => "u", isCollaborator: async () => false,
    logger: { info() {}, warn() {}, error: (...a: unknown[]) => errors.push(a) } as any,
    loadDocUpdate: load, saveDocUpdate: async () => {},
  } as any);
  const events: Record<string, unknown[]> = {};
  const socket: any = { data: { uid: "u", projectId: "p", role: "owner" }, join() {}, emit: (e: string, v: unknown) => { (events[e] ||= []).push(v); }, on() {}, to: () => ({ emit() {} }), disconnect: () => { events.disconnected = [true]; } };
  return { connect: () => onConnection!(socket), events, errors };
}

test("zero-length stored ydoc syncs an empty document instead of crashing", async () => {
  const h = harness(async () => new Uint8Array(0));
  await h.connect();
  assert.equal(h.events.crdt_sync?.length, 1);
  assert.equal(h.errors.length, 0);
});

test("unreadable stored ydoc is contained: logged, empty doc served, no rejection", async () => {
  const h = harness(async () => new Uint8Array([255, 255, 255, 9]));
  await h.connect();
  assert.equal(h.events.crdt_sync?.length, 1);
  assert.equal(h.errors.length, 1);
});

test("a failing load disconnects only that socket and never rejects", async () => {
  const h = harness(async () => { throw new Error("db down"); });
  await h.connect();
  assert.deepEqual(h.events.disconnected, [true]);
});
