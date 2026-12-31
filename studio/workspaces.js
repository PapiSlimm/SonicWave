// Adaptive workspaces (SonicWave DAW spec "floating inspector / HUD / adaptive workspaces").
// Layout is a per-browser convenience, never part of the project: it is stored under one localStorage key, and
// every storage or value problem falls back to the default so the studio always opens.
export const LAYOUTS = Object.freeze({
  arrange: 'Arrange',
  mix: 'Mix (tall mixer)',
  focus: 'Focus (timeline only)',
  float: 'Floating inspector',
});
export const DEFAULT_LAYOUT = 'arrange';
export const LAYOUT_KEY = 'sonicwave.studio.layout.v1';
export const normalizeLayout = (v) => (typeof v === 'string' && Object.hasOwn(LAYOUTS, v) ? v : DEFAULT_LAYOUT);

export function loadLayout(storage) {
  try {
    const raw = storage?.getItem(LAYOUT_KEY);
    if (!raw) return { name: DEFAULT_LAYOUT, pos: null };
    const o = JSON.parse(raw);
    const pos = o && Number.isFinite(o.x) && Number.isFinite(o.y) ? { x: o.x, y: o.y } : null;
    return { name: normalizeLayout(o?.name), pos };
  } catch { return { name: DEFAULT_LAYOUT, pos: null }; }
}
export function saveLayout(storage, name, pos) {
  try { storage?.setItem(LAYOUT_KEY, JSON.stringify({ name: normalizeLayout(name), ...(pos ? { x: Math.round(pos.x), y: Math.round(pos.y) } : {}) })); return true; } catch { return false; }
}
/** Keep a floating panel fully on screen (at least `margin` px from every edge). */
export function clampPanel(pos, view, size, margin = 8) {
  const maxX = Math.max(margin, view.width - size.width - margin), maxY = Math.max(margin, view.height - size.height - margin);
  const x = Number.isFinite(pos?.x) ? pos.x : maxX, y = Number.isFinite(pos?.y) ? pos.y : maxY;
  return { x: Math.min(Math.max(margin, x), maxX), y: Math.min(Math.max(margin, y), maxY) };
}
