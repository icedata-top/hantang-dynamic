import type { Pool, PoolClient } from "pg";
import type {
  PersistableVideoMinuteSample,
  ProcessedVideoCollectionInput,
} from "../types/models/minute.js";

export type DatabaseQuery = Pick<PoolClient, "query">;

export interface ProcessedVideoCollectionOptions {
  bootstrapPriority?: number;
  bootstrapTtlHours?: number;
  bootstrapLabelContentTypes?: string[];
  bootstrapLabelOrigin?: string;
  bootstrapLabelWriters?: string[];
  bootstrapTidV2Allowlist?: number[];
  processedBackfillNewVideoAgeDays?: number;
}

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

export async function upsertCollectionStateFromProcessedVideo(
  pool: DatabaseQuery,
  input: ProcessedVideoCollectionInput,
  now = new Date(),
  options?: ProcessedVideoCollectionOptions,
): Promise<string> {
  const result = await pool.query(
    `
    SELECT fn_upsert_collection_state_from_processed_video(
      $1::bigint,
      $2::bigint,
      $3::bigint,
      $4::integer,
      $5::text,
      $6::text,
      $7::text,
      $8::boolean,
      $9::boolean,
      $10::timestamptz,
      $11::integer,
      $12::integer,
      $13::text[],
      $14::text,
      $15::text[],
      $16::integer[],
      $17::integer
    ) AS result
  `,
    [
      input.aid.toString(),
      input.pubdate ?? null,
      input.ctime ?? null,
      input.tidV2 ?? null,
      input.labelContentType ?? null,
      input.labelOrigin ?? null,
      input.labeledBy ?? null,
      input.isDeleted ?? false,
      input.isFiltered ?? null,
      now,
      options?.bootstrapPriority ?? 10,
      options?.bootstrapTtlHours ?? 55,
      options?.bootstrapLabelContentTypes ?? ["vocaloid", "maybe_vocaloid"],
      options?.bootstrapLabelOrigin ?? "rule",
      options?.bootstrapLabelWriters ?? [
        "classification_apply",
        "classification_trigger",
      ],
      options?.bootstrapTidV2Allowlist ?? [2022, 2061],
      options?.processedBackfillNewVideoAgeDays ?? 7,
    ],
  );
  return String(result.rows[0]?.result ?? "unknown");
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
