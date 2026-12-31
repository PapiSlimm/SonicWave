// Best-effort, per-user audio cache on the Origin Private File System
// (SonicWave DAW spec, Priority 2 "OPFS caching").
//
// Why it is safe to ship on a shared computer:
//  - entries are namespaced by account id, and the studio clears the whole cache at sign-out;
//  - a cache failure of any kind (no OPFS, quota, private window, corrupt file) behaves as a miss,
//    so the caller simply downloads again. Nothing here can break loading or saving a project.
// Cached keys are server-generated immutable names (uploads/<owner>/<file>, AI audio uuids), so a
// hit never serves stale audio for the same key.
export const DEFAULT_MAX_BYTES = 512 * 1024 ** 2;
export const MAX_ENTRY_BYTES = 100 * 1024 ** 2; // same ceiling as engine.decode

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{getRoot?:()=>Promise<any>, maxBytes?:number, dirName?:string}} [options] getRoot is injectable for tests.
 */
export function createAudioCache({ getRoot, maxBytes = DEFAULT_MAX_BYTES, dirName = 'sonicwave-audio-v1' } = {}) {
  const root = getRoot ?? (() => (globalThis.navigator?.storage?.getDirectory ? navigator.storage.getDirectory() : Promise.reject(new Error('OPFS unavailable'))));
  let dirPromise;
  const dir = () => (dirPromise ??= root().then((r) => r.getDirectoryHandle(dirName, { create: true })).catch((e) => { dirPromise = undefined; throw e; }));
  const nameFor = async (namespace, key) => `${(await sha256Hex(String(namespace))).slice(0, 16)}-${(await sha256Hex(`${namespace}\n${key}`)).slice(0, 48)}`;
  const usable = (namespace, key) => typeof namespace === 'string' && namespace.length > 0 && typeof key === 'string' && key.length > 0;

  async function get(namespace, key) {
    if (!usable(namespace, key)) return null;
    try {
      const handle = await (await dir()).getFileHandle(await nameFor(namespace, key));
      const file = await handle.getFile();
      return file.size > 0 && file.size <= MAX_ENTRY_BYTES ? file : null;
    } catch { return null; }
  }

  async function entries() {
    const out = [];
    for await (const [name, handle] of (await dir()).entries()) {
      if (handle.kind !== 'file') continue;
      try { const f = await handle.getFile(); out.push({ name, size: f.size, time: f.lastModified }); } catch { /* skip unreadable */ }
    }
    return out;
  }

  async function evictFor(incoming) {
    const d = await dir();
    const list = (await entries()).sort((a, b) => a.time - b.time); // oldest first
    let total = list.reduce((n, e) => n + e.size, 0);
    for (const e of list) {
      if (total + incoming <= maxBytes) break;
      try { await d.removeEntry(e.name); total -= e.size; } catch { /* in use: leave it */ }
    }
    return total + incoming <= maxBytes;
  }

  async function put(namespace, key, blob) {
    if (!usable(namespace, key) || !blob || !(blob.size > 0) || blob.size > MAX_ENTRY_BYTES || blob.size > maxBytes) return false;
    try {
      if (!(await evictFor(blob.size))) return false;
      const handle = await (await dir()).getFileHandle(await nameFor(namespace, key), { create: true });
      const writable = await handle.createWritable(); // swaps in on close, so a crash never leaves a half-written entry
      await writable.write(blob);
      await writable.close();
      return true;
    } catch { return false; }
  }

  /** Remove one account's entries, or everything when no namespace is given. */
  async function clear(namespace) {
    try {
      const d = await dir();
      const prefix = namespace === undefined ? '' : `${(await sha256Hex(String(namespace))).slice(0, 16)}-`;
      for (const e of await entries()) if (e.name.startsWith(prefix)) { try { await d.removeEntry(e.name); } catch { /* ignore */ } }
      return true;
    } catch { return false; }
  }

  /** Serve from cache, else download once and keep it. `fetcher` errors propagate (the cache never hides a real failure). */
  async function through(namespace, key, fetcher) {
    const hit = await get(namespace, key);
    if (hit) return hit;
    const blob = await fetcher();
    if (blob) put(namespace, key, blob).catch(() => {}); // fire-and-forget
    return blob;
  }

  return { get, put, clear, through };
}
