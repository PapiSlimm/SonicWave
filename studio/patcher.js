// Node patcher (SonicWave DAW spec, Module 1 "node-canvas patcher").
// A drag-and-connect view of the bus routing graph: tracks -> buses -> master.
// The graph itself is the project's schema-v2 routing (track.busId, bus.targetBusId); this module only
// lays it out and edits it through the existing pure model helpers, so every rule (acyclic, depth <= 8,
// 32 buses) is enforced in exactly one place. Node positions are derived, never stored.
import { MASTER, MAX_BUS_DEPTH, validateRouting } from './routing.js';
import { setTrackBus, updateBus } from './model.js';

export const NODE_W = 150, NODE_H = 44, COL_GAP = 110, ROW_GAP = 14, PAD = 20, PORT_R = 6;
export const keyOf = { track: (id) => 't:' + id, bus: (id) => 'b:' + id, master: 'master' };
const parseKey = (key) => (key === 'master' ? { kind: 'master' } : key.startsWith('t:') ? { kind: 'track', id: key.slice(2) } : key.startsWith('b:') ? { kind: 'bus', id: key.slice(2) } : null);

/** Column of every bus = 1 + the longest chain of feeders behind it; tracks are column 0; master is last. */
export function layoutGraph(state) {
  const buses = state.buses || [], tracks = state.tracks || [];
  const order = buses.length ? validateRouting(buses, tracks).order : [];
  const col = new Map(buses.map((b) => [b.id, 1]));
  for (const id of order) {
    const bus = buses.find((b) => b.id === id);
    if (!bus) continue; // the trailing "master" entry
    const t = bus.targetBusId;
    if (t) col.set(t, Math.max(col.get(t), col.get(id) + 1));
  }
  const masterCol = Math.max(1, ...col.values()) + 1;
  const columns = new Map();
  const place = (c, n) => { if (!columns.has(c)) columns.set(c, []); columns.get(c).push(n); };
  tracks.forEach((t) => place(0, { key: keyOf.track(t.id), kind: 'track', id: t.id, label: t.name || 'Track', muted: !!t.muted }));
  buses.forEach((b) => place(col.get(b.id), { key: keyOf.bus(b.id), kind: 'bus', id: b.id, label: b.name || 'Bus', muted: !!b.muted, gainDb: b.gainDb }));
  place(masterCol, { key: keyOf.master, kind: 'master', id: MASTER, label: 'Master' });
  const nodes = [];
  let rows = 1;
  for (const [c, list] of columns) {
    rows = Math.max(rows, list.length);
    list.forEach((n, row) => nodes.push({ ...n, col: c, row, x: PAD + c * (NODE_W + COL_GAP), y: PAD + row * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H }));
  }
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const edges = [];
  for (const t of tracks) edges.push({ from: keyOf.track(t.id), to: t.busId ? keyOf.bus(t.busId) : keyOf.master });
  for (const b of buses) edges.push({ from: keyOf.bus(b.id), to: b.targetBusId ? keyOf.bus(b.targetBusId) : keyOf.master });
  for (const e of edges) e.key = e.from + '>' + e.to;
  return {
    nodes, edges, byKey,
    width: PAD * 2 + (masterCol + 1) * NODE_W + masterCol * COL_GAP,
    height: PAD * 2 + rows * NODE_H + (rows - 1) * ROW_GAP,
  };
}

/** Cubic cable between an output port (right edge) and an input port (left edge). */
export function cablePath(x1, y1, x2, y2) {
  const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
  return `M${x1} ${y1}C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`;
}
export const outPort = (n) => ({ x: n.x + n.w, y: n.y + n.h / 2 });
export const inPort = (n) => ({ x: n.x, y: n.y + n.h / 2 });

/** Can the output of `fromKey` be patched into `toKey`? Mirrors the model rules so the UI can pre-flight a drop. */
export function canConnect(state, fromKey, toKey) {
  const from = parseKey(fromKey), to = parseKey(toKey);
  if (!from || !to || from.kind === 'master') return { ok: false, reason: 'Master has no output' };
  if (to.kind === 'track') return { ok: false, reason: 'Tracks have no input' };
  if (fromKey === toKey) return { ok: false, reason: 'A bus cannot feed itself' };
  const buses = state.buses || [];
  if (from.kind === 'track' && !(state.tracks || []).some((t) => t.id === from.id)) return { ok: false, reason: 'Track not found' };
  if (from.kind === 'bus' && !buses.some((b) => b.id === from.id)) return { ok: false, reason: 'Bus not found' };
  if (to.kind === 'bus' && !buses.some((b) => b.id === to.id)) return { ok: false, reason: 'Unknown bus' };
  if (from.kind === 'bus') {
    const target = to.kind === 'master' ? undefined : to.id;
    const next = buses.map((b) => (b.id === from.id ? { ...b, targetBusId: target } : b));
    try { validateRouting(next, state.tracks || []); } catch (e) {
      return { ok: false, reason: /cycle/i.test(e.message) ? 'That routing would create a loop' : 'Bus chains can be at most ' + MAX_BUS_DEPTH + ' deep' };
    }
  }
  return { ok: true };
}

/** Apply a patch. Returns the new state; throws the model's error for an invalid request. */
export function connect(state, fromKey, toKey) {
  const check = canConnect(state, fromKey, toKey);
  if (!check.ok) throw Error(check.reason);
  const from = parseKey(fromKey), to = parseKey(toKey), dest = to.kind === 'master' ? null : to.id;
  return from.kind === 'track' ? setTrackBus(state, from.id, dest) : updateBus(state, from.id, { targetBusId: dest });
}
/** Unplug a cable: the source falls back to master. */
export const disconnect = (state, fromKey) => connect(state, fromKey, keyOf.master);

// ---------------------------------------------------------------------------------------------
// View. Plain SVG so it scales, is inspectable, and every node/cable carries a label for assistive tech.
const NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, text) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  return n;
};

/**
 * Mount the patch bay into `host`. `api` = { getState, apply(nextState), report(err) }.
 * Returns { refresh(), destroy() }.
 */
export function mountPatcher(host, api) {
  const scroller = document.createElement('div');
  scroller.className = 'patch-scroll';
  const hint = document.createElement('p');
  hint.className = 'inspector-note patch-hint';
  hint.textContent = 'Drag from a right-hand port to a left-hand port to patch. Click a cable to unplug it (it falls back to Master).';
  host.append(hint, scroller);
  let drag = null, svg = null, live = null;

  function dropTarget(x, y, layout) {
    for (const n of layout.nodes) if (n.kind !== 'track' && x >= n.x - 10 && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) return n;
    return null;
  }
  function toLocal(ev) {
    const r = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
    return { x: ((ev.clientX - r.left) / r.width) * vb.width, y: ((ev.clientY - r.top) / r.height) * vb.height };
  }
  const announce = (text) => { if (live) live.textContent = text; };

  function refresh() {
    const state = api.getState(), layout = layoutGraph(state);
    svg = svgEl('svg', { class: 'patch-svg', viewBox: `0 0 ${layout.width} ${layout.height}`, width: layout.width, height: layout.height, role: 'group', 'aria-label': 'Signal routing: tracks to buses to master' });
    live = svgEl('text', { class: 'patch-live', x: -9999, y: -9999, role: 'status', 'aria-live': 'polite' });
    const cables = svgEl('g', { class: 'patch-cables' }), nodes = svgEl('g', { class: 'patch-nodes' });
    for (const e of layout.edges) {
      const a = layout.byKey.get(e.from), b = layout.byKey.get(e.to), p = outPort(a), q = inPort(b);
      const g = svgEl('g', { class: 'patch-cable', 'data-edge': e.key, tabindex: 0, role: 'button', 'aria-label': `Unplug ${a.label} from ${b.label}` });
      g.append(svgEl('path', { d: cablePath(p.x, p.y, q.x, q.y), class: 'patch-cable-hit' }), svgEl('path', { d: cablePath(p.x, p.y, q.x, q.y), class: 'patch-cable-line' + (a.muted ? ' muted' : '') }));
      const unplug = () => {
        if (b.kind === 'master') { announce(a.label + ' already goes to Master'); return; }
        try { api.apply(disconnect(api.getState(), e.from)); } catch (err) { api.report(err); }
      };
      g.addEventListener('click', unplug);
      g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Delete') { ev.preventDefault(); unplug(); } });
      cables.append(g);
    }
    for (const n of layout.nodes) {
      const g = svgEl('g', { class: `patch-node ${n.kind}${n.muted ? ' is-muted' : ''}`, 'data-key': n.key, transform: `translate(${n.x} ${n.y})` });
      g.append(svgEl('rect', { class: 'patch-box', width: n.w, height: n.h, rx: 8 }));
      const label = n.label.length > 17 ? n.label.slice(0, 16) + '…' : n.label;
      g.append(svgEl('text', { class: 'patch-label', x: n.w / 2, y: n.kind === 'bus' ? 19 : 26, 'text-anchor': 'middle' }, label));
      if (n.kind === 'bus') g.append(svgEl('text', { class: 'patch-sub', x: n.w / 2, y: 34, 'text-anchor': 'middle' }, (n.muted ? 'muted · ' : '') + (Number(n.gainDb) || 0).toFixed(1) + ' dB'));
      const title = svgEl('title', {}, n.kind === 'track' ? 'Track ' + n.label : n.kind === 'bus' ? 'Bus ' + n.label : 'Master output');
      g.append(title);
      if (n.kind !== 'track') g.append(svgEl('circle', { class: 'patch-port in', cx: 0, cy: n.h / 2, r: PORT_R, 'data-in': n.key }));
      if (n.kind !== 'master') {
        const port = svgEl('circle', { class: 'patch-port out', cx: n.w, cy: n.h / 2, r: PORT_R, 'data-out': n.key, tabindex: -1 });
        port.addEventListener('pointerdown', (ev) => {
          ev.preventDefault(); port.setPointerCapture(ev.pointerId);
          const start = outPort(n), pt = toLocal(ev), line = svgEl('path', { class: 'patch-cable-line drag', d: cablePath(start.x, start.y, pt.x, pt.y) });
          cables.append(line); drag = { from: n.key, line, start, layout };
        });
        port.addEventListener('pointermove', (ev) => {
          if (!drag || drag.from !== n.key) return;
          const pt = toLocal(ev), t = dropTarget(pt.x, pt.y, layout);
          drag.line.setAttribute('d', cablePath(drag.start.x, drag.start.y, pt.x, pt.y));
          for (const g2 of nodes.children) g2.classList.remove('can-drop', 'cannot-drop');
          if (t) nodes.querySelector(`[data-key="${CSS.escape(t.key)}"]`)?.classList.add(canConnect(api.getState(), n.key, t.key).ok ? 'can-drop' : 'cannot-drop');
        });
        const finish = (ev, cancelled) => {
          if (!drag || drag.from !== n.key) return;
          const pt = toLocal(ev), t = cancelled ? null : dropTarget(pt.x, pt.y, layout), from = drag.from;
          drag = null;
          if (t) {
            try { api.apply(connect(api.getState(), from, t.key)); announce(n.label + ' patched to ' + t.label); return; } catch (err) { api.report(err); }
          }
          refresh();
        };
        port.addEventListener('pointerup', (ev) => finish(ev, false));
        port.addEventListener('pointercancel', (ev) => finish(ev, true));
        g.append(port);
      }
      nodes.append(g);
    }
    svg.append(cables, nodes, live);
    scroller.replaceChildren(svg);
  }
  refresh();
  return { refresh, destroy() { drag = null; host.replaceChildren(); } };
}
