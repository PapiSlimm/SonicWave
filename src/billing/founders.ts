/**
 * The first 200 members use SonicWave free, on the Creator plan (20 AI songs a month, 50 GB). A later paid plan replaces
 * it as usual, and an existing plan is never touched.
 */
import type { Db } from "../db/pg.js";

export const FOUNDER_SEATS = 200;

export async function claimFounderSeat(db: Pick<Db, "query">, userId: string): Promise<boolean> {
  const { rows } = await db.query<{ plan: string }>(
    `INSERT INTO entitlements (user_id, plan)
     SELECT $1, 'CREATOR' WHERE (SELECT count(*) FROM users) <= $2
     ON CONFLICT (user_id) DO NOTHING RETURNING plan`,
    [userId, FOUNDER_SEATS],
  );
  return rows.length > 0;
}
