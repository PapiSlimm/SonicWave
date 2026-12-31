/**
 * Atomic AI-generation quota (L100.1, P1).
 *
 * Old flow: COUNT(success rows) -> call MiniMax (up to 8 minutes) -> INSERT row.
 * N concurrent requests all saw the same count, so a PRO user with 1 generation
 * left could start N of them.
 *
 * New flow: inside one transaction, under a per-user advisory lock, count
 * `success` + in-flight `pending` rows and INSERT a `pending` reservation.
 * The caller then settles the reservation (success / failed). Failed
 * reservations stop counting; stale pending rows expire after PENDING_TTL_MIN
 * so a crashed instance cannot lock a user out forever.
 */
export type Query = (text: string, params?: any[]) => Promise<{ rows: any[] }>;
export type WithTx = <T>(fn: (q: Query) => Promise<T>) => Promise<T>;

export const PENDING_TTL_MIN = 15;

export type Reservation =
  | { ok: true; id: string }
  | { ok: false; used: number };

export async function reserveAiQuota(
  withTx: WithTx,
  args: { id: string; uid: string; projectId: string | null; limit: number | null },
): Promise<Reservation> {
  return withTx(async (q) => {
    await q("SELECT pg_advisory_xact_lock(hashtext($1))", [`ai-quota:${args.uid}`]);
    if (args.limit !== null) {
      const { rows } = await q(
        `SELECT COUNT(*)::text AS cnt
           FROM ai_generation_usage
          WHERE user_id = $1
            AND provider = 'minimax'
            AND created_at >= date_trunc('month', now())
            AND (status = 'success'
                 OR (status = 'pending' AND created_at > now() - make_interval(mins => $2::int)))`,
        [args.uid, PENDING_TTL_MIN],
      );
      const used = parseInt(rows[0]?.cnt ?? "0", 10);
      if (used >= args.limit) return { ok: false as const, used };
    }
    await q(
      "INSERT INTO ai_generation_usage (id, user_id, project_id, status) VALUES ($1, $2, $3, 'pending')",
      [args.id, args.uid, args.projectId],
    );
    return { ok: true as const, id: args.id };
  });
}

export async function settleAiQuota(
  query: Query,
  id: string,
  status: "success" | "failed",
  trackId?: string,
): Promise<void> {
  await query(
    "UPDATE ai_generation_usage SET status = $2, track_id = COALESCE($3, track_id) WHERE id = $1",
    [id, status, trackId ?? null],
  );
}
