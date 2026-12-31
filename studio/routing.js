// Bus routing graph (SonicWave DAW spec, Module 1 §3 "DSP Routing Graph" + rule 4 "DAG cycle prevention").
//
// Pure and allocation-light so the same validation can run in the editor (reject a patch
// before it is applied), in the server schema, and in a future worklet. Buses form a
// directed acyclic graph that always ends at the implicit "master" bus.
export const MASTER = 'master';
export const MAX_BUSES = 32;
export const MAX_BUS_DEPTH = 8;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const isBusId = (v) => typeof v === 'string' && ID.test(v) && v !== MASTER;

/** Does pointing `busId` at `targetId` close a loop? (UI pre-flight for patching.) */
export function wouldCreateCycle(buses, busId, targetId) {
  if (targetId === MASTER) return false;
  const next = new Map(buses.map((b) => [b.id, b.targetBusId ?? MASTER]));
  next.set(busId, targetId);
  const seen = new Set();
  for (let cur = busId; cur && cur !== MASTER; cur = next.get(cur)) {
    if (seen.has(cur)) return true;
    seen.add(cur);
  }
  return false;
}

/**
 * Validate a routing graph and return the processing order (every bus after all buses feeding it,
 * "master" last) plus the longest chain length. Throws Error with a stable message on any violation.
 * @param {{id:string,targetBusId?:string}[]} buses
 * @param {{id:string,busId?:string}[]} [tracks]
 */
export function validateRouting(buses, tracks = []) {
  if (!Array.isArray(buses) || buses.length > MAX_BUSES) throw Error('Too many buses');
  const byId = new Map();
  for (const b of buses) {
    if (!b || typeof b.id !== 'string' || !ID.test(b.id) || b.id === MASTER) throw Error('Invalid bus id');
    if (byId.has(b.id)) throw Error('Duplicate bus id');
    byId.set(b.id, b);
  }
  const target = (b) => (b.targetBusId === undefined || b.targetBusId === null ? MASTER : b.targetBusId);
  for (const b of buses) {
    const t = target(b);
    if (t === b.id) throw Error('Bus cannot feed itself');
    if (t !== MASTER && !byId.has(t)) throw Error('Unknown bus target');
  }
  for (const t of tracks) {
    const dest = t?.busId ?? MASTER;
    if (dest !== MASTER && !byId.has(dest)) throw Error('Track routed to unknown bus');
  }
  // Kahn's algorithm from the leaves: a bus is ready once everything feeding it has been emitted.
  const indegree = new Map(buses.map((b) => [b.id, 0]));
  for (const b of buses) { const t = target(b); if (t !== MASTER) indegree.set(t, indegree.get(t) + 1); }
  const ready = buses.filter((b) => indegree.get(b.id) === 0).map((b) => b.id);
  const order = [], depth = new Map(buses.map((b) => [b.id, 1]));
  let longest = buses.length ? 1 : 0;
  while (ready.length) {
    const id = ready.shift();
    order.push(id);
    const t = target(byId.get(id));
    if (t === MASTER) continue;
    depth.set(t, Math.max(depth.get(t), depth.get(id) + 1));
    longest = Math.max(longest, depth.get(t));
    indegree.set(t, indegree.get(t) - 1);
    if (indegree.get(t) === 0) ready.push(t);
  }
  if (order.length !== buses.length) throw Error('Routing contains a cycle');
  if (longest > MAX_BUS_DEPTH) throw Error('Routing chain too deep');
  order.push(MASTER);
  return { order, depth: longest };
}

/**
 * Total linear gain between a source routed to `busId` and the master input: the product of every
 * bus gain on the way, 0 if any bus on the way is muted. Buses are pure linear gain stages, so
 * scaling each processed track by this value and summing equals summing bus by bus. Used by the
 * server's effects render; the browser builds the same chain from gain nodes. Fails closed on
 * invalid routing.
 * @param {{id:string,gainDb?:number,muted?:boolean,targetBusId?:string}[]} buses
 * @returns {(busId?:string)=>number}
 */
export function busPathGains(buses = [], tracks = []) {
  const { order } = validateRouting(buses, tracks), byId = new Map(buses.map((b) => [b.id, b])), total = new Map([[MASTER, 1]]);
  for (const id of [...order].reverse()) {
    if (id === MASTER) continue;
    const b = byId.get(id);
    total.set(id, b.muted ? 0 : 10 ** ((b.gainDb ?? 0) / 20) * total.get(b.targetBusId ?? MASTER));
  }
  return (busId) => total.get(busId ?? MASTER);
}

/**
 * Stereo gains for pan in [-1, 1]. "balance" is the studio's current law (identical in the live
 * engine, the DSP worklet and the ffmpeg render, so saved mixes keep sounding the same);
 * "constant-power" is the spec's equal-power law (-3 dB at centre), reserved for new projects.
 */
export function panGains(pan, law = 'balance') {
  const p = Number.isFinite(pan) ? Math.max(-1, Math.min(1, pan)) : 0;
  if (law === 'constant-power') { const a = (p + 1) * Math.PI / 4; return { left: Math.cos(a), right: Math.sin(a) }; }
  return { left: Math.min(1, 1 - p), right: Math.min(1, 1 + p) };
}
