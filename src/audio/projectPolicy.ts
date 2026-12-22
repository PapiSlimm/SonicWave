/**
 * Who may supply media to a project (L100.2).
 *
 * One place builds the ownership policy used by the render worker, by project
 * saves (so bad clip references are rejected when they are written, not only
 * when rendered), and by the studio media proxy.
 */
import type { Db } from "../db/pg.js";
import { referencedAiTrackIds, type MixPolicy } from "./projectMix.ts";

type Q = Pick<Db, "query">;

/** Project owner + accepted collaborators, or null if the project does not exist. */
export async function loadMemberIds(db: Q, projectId: string): Promise<Set<string> | null> {
  const { rows: [p] } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM projects WHERE id = $1", [projectId],
  );
  if (!p) return null;
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM project_collaborators WHERE project_id = $1", [projectId],
  );
  return new Set<string>([p.user_id, ...rows.map((r) => r.user_id)]);
}

/** MixPolicy for `state`: members, plus the AI tracks they generated (or attached to this project). */
export async function loadMixPolicy(db: Q, projectId: string, state: unknown): Promise<MixPolicy | null> {
  const memberIds = await loadMemberIds(db, projectId);
  if (!memberIds) return null;
  const refs = referencedAiTrackIds(state);
  let allowedAiTrackIds = new Set<string>();
  if (refs.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM generated_tracks
        WHERE id = ANY($1::text[]) AND (user_id = ANY($2::text[]) OR project_id = $3)`,
      [refs, [...memberIds], projectId],
    );
    allowedAiTrackIds = new Set(rows.map((r) => r.id.toLowerCase()));
  }
  return { memberIds, allowedAiTrackIds };
}
