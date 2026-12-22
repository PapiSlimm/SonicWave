/**
 * Collaboration persistence that cannot lose edits (L100.1, P1).
 *
 * Each instance keeps an in-memory Y.Doc per active project and used to
 * OVERWRITE `project_states.ydoc` with its own full state on save. With two
 * instances serving one project, whichever saved last erased the other's edits.
 *
 * Yjs updates are CRDT-mergeable, so persistence is now a MERGE under a row
 * lock: read the stored state, merge the incoming update into it, write back.
 * Merging is commutative and idempotent, so concurrent saves from any number of
 * instances converge on the union of all edits.
 */
import * as Y from "yjs";
import type { Db } from "../db/pg.ts";
import { withTransaction } from "../db/pg.ts";

/** Pure: union of the stored update and an incoming update. */
export function mergeDocUpdates(existing: Uint8Array | null | undefined, incoming: Uint8Array): Uint8Array {
  if (!existing || existing.length === 0) return incoming;
  return Y.mergeUpdates([existing, incoming]);
}

export async function mergeAndSaveDoc(db: Db, projectId: string, incoming: Uint8Array): Promise<void> {
  await withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ ydoc: Buffer | null }>(
      "SELECT ydoc FROM project_states WHERE project_id = $1 FOR UPDATE",
      [projectId],
    );
    if (rows.length === 0) return; // project deleted while editing
    const current = rows[0]!.ydoc ? new Uint8Array(rows[0]!.ydoc) : null;
    const merged = mergeDocUpdates(current, incoming);
    await tx.query(
      "UPDATE project_states SET ydoc = $1, updated_at = now() WHERE project_id = $2",
      [Buffer.from(merged), projectId],
    );
  });
}
