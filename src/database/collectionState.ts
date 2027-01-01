import type { Pool, PoolClient } from "pg";
import type { PersistableVideoMinuteSample } from "../types/models/minute.js";

export type DatabaseQuery = Pick<PoolClient, "query">;

export async function refreshVideoCollectionStateFromDaily(
  pool: Pool,
  aids?: bigint[],
  now = new Date(),
  options?: {
    targetDeltaPerSample?: number;
    targetDeltaLower?: number;
    targetDeltaUpper?: number;
    minPositivePriority?: number;
    maxPositivePriority?: number;
    businessTimezone?: string;
  },
): Promise<number> {
  const result = await pool.query(
    `
    SELECT fn_refresh_video_collection_state_from_daily(
      $1::bigint[],
      $2::timestamptz,
      $3::integer,
      $4::integer,
      $5::integer,
      $6::integer,
      $7::integer,
      $8::text
    ) AS count
  `,
    [
      aids?.map((aid) => aid.toString()) ?? null,
      now,
      options?.targetDeltaPerSample ?? 100,
      options?.targetDeltaLower ?? 50,
      options?.targetDeltaUpper ?? 200,
      options?.minPositivePriority ?? 1,
      options?.maxPositivePriority ?? 720,
      options?.businessTimezone ?? "Asia/Shanghai",
    ],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * Give videos that are in `video_static` their collection state row and start
 * the trial of the new ones. Safe to repeat.
 */
export async function startVideoCollection(
  pool: Pick<Pool, "query">,
  aids: bigint[],
): Promise<number> {
  const result = await pool.query(
    "SELECT fn_start_video_collection($1::bigint[]) AS count",
    [aids.map((aid) => aid.toString())],
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function getNextMinuteDueAt(
  pool: Pool,
  now = new Date(),
): Promise<Date | null> {
  const result = await pool.query("SELECT fn_next_minute_due_at($1) AS due", [
    now,
  ]);
  const due = result.rows[0]?.due;
  return due ? new Date(due) : null;
}

/**
 * `nearGate` marks the videos that must be sampled without waiting for a
 * fuller batch: those near a view gate and those at interval 1, which all fall
 * due at the same time.
 * `needsSeconds` marks those that cannot wait for their Watch Later list: due
 * less than 75 s after the last sample and off the shared schedule, as a video
 * close to a view gate is.
 * A `limit` of null selects every due video.
 */
export async function selectDueMinuteVideos(
  pool: Pool,
  limit: number | null = 50,
  now = new Date(),
): Promise<
  {
    aid: bigint;
    lastView: bigint | null;
    nearGate: boolean;
    dueAt: Date;
    needsSeconds: boolean;
    watchLaterManagedAccountIds: bigint[];
  }[]
> {
  const result = await pool.query(
    `SELECT due.aid, due.last_view,
       due.near_gate OR state.priority = 1 AS near_gate,
       COALESCE(
         due.due_at > state.last_minute_success_at
         AND due.due_at - state.last_minute_success_at < interval '75 seconds'
         AND due.due_at <> fn_video_collection_next_due_at(
           due.aid, state.priority, due.due_at
         ),
         false
       ) AS needs_seconds,
       due.due_at, due.watch_later_managed_account_ids
     FROM fn_select_due_minute_videos($1, $2) AS due
     JOIN video_collection_state AS state ON state.aid = due.aid
     ORDER BY due.due_at, due.aid`,
    [now, limit],
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    aid: BigInt(row.aid as string | number),
    lastView:
      row.last_view === null || row.last_view === undefined
        ? null
        : BigInt(row.last_view as string | number),
    nearGate: row.near_gate as boolean,
    dueAt: new Date(row.due_at as string | number),
    needsSeconds: row.needs_seconds as boolean,
    watchLaterManagedAccountIds: Array.isArray(
      row.watch_later_managed_account_ids,
    )
      ? row.watch_later_managed_account_ids.map((value) =>
          BigInt(value as string | number),
        )
      : [],
  }));
}

export async function advanceSuppressedMinuteSamples(
  pool: Pool,
  samples: Pick<PersistableVideoMinuteSample, "aid" | "time" | "view">[],
): Promise<number> {
  if (samples.length === 0) return 0;
  const result = await pool.query(
    "SELECT fn_advance_suppressed_minute_samples($1::bigint[], $2::timestamptz[], $3::bigint[]) AS count",
    [
      samples.map((sample) => sample.aid.toString()),
      samples.map((sample) => sample.time),
      samples.map((sample) => sample.view),
    ],
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function advanceFailedMinuteVideos(
  pool: Pool,
  aids: bigint[],
  attemptStartedAt: Date,
  now = new Date(),
): Promise<number> {
  if (aids.length === 0) return 0;
  const result = await pool.query(
    "SELECT fn_advance_failed_minute_videos($1::bigint[], $2, $3) AS count",
    [aids.map((a) => a.toString()), attemptStartedAt, now],
  );
  return Number(result.rows[0]?.count ?? 0);
}
