/**
 * Append a generated track to a project's timeline.
 *
 * Optimistic concurrency: the UPDATE only succeeds if nobody else bumped the version in
 * between; on conflict we re-read and retry, so a concurrent edit is never overwritten.
 * Clip schema = what the render pipeline reads (startTime in SECONDS, src =
 * /api/ai/audio/<id>, track gainDb). `startMs` / `volume` are kept for existing UI code
 * and are understood by audio/projectMix.ts.
 */
type DbQuery = <T = any>(text: string, params?: any[]) => Promise<{ rows: T[] }>;

export async function appendAiTrack(query: DbQuery, projectId: string, t: { id: string; title: string; audioUrl: string; durationMs: number | null }): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { rows } = await query<{ state: any; version: number }>("SELECT state, version FROM project_states WHERE project_id = $1", [projectId]);
    const cur = rows[0];
    if (!cur) return false;
    const state = cur.state || { tracks: [] };
    if (!Array.isArray(state.tracks)) state.tracks = [];
    state.tracks.push({
      id: `ai_${t.id}`, name: t.title, type: "audio", source: "ai-generated", src: t.audioUrl, durationMs: t.durationMs, volume: 1, gainDb: 0, muted: false,
      clips: [{ id: `clip_${t.id}`, src: t.audioUrl, startTime: 0, startMs: 0, offsetMs: 0, durationMs: t.durationMs, ...(t.durationMs !== null ? { durationSec: t.durationMs / 1000 } : {}) }],
    });
    const upd = await query(
      `UPDATE project_states SET state = $1::jsonb, version = version + 1, updated_at = now()
        WHERE project_id = $2 AND version = $3 RETURNING version`,
      [JSON.stringify(state), projectId, cur.version]);
    if (upd.rows.length > 0) return true;
  }
  return false;
}
