import type { Pool } from "pg";
import { updateProcessedVideoMetadata } from "./videos.js";

export type WatchLaterAction = "add" | "delete";

/**
 * The target set: 2/5 by newest publish date, then 3/5 by shortest sampling
 * interval among the others, videos at 60 minutes or less before all slower
 * ones, and of those the measured ones before the ones still at the trial's
 * `trialPriority`.
 * A video in `listedAids` (on a list now) leaves only for a clearly more urgent
 * one, so changes of the interval do not swap videos every cycle. Among the
 * newest it is ranked as if its age were half, at 60 minutes or less as if its
 * interval were half. Above 60 minutes an unlisted video has to be 8 times as
 * urgent: a listed video is compared every 75 s and slows down with the night
 * at once, an unlisted one only at its next sample.
 */
export async function getDesiredWatchLaterSet(
  pool: Pool,
  targetCount: number,
  listedAids: readonly bigint[],
  trialPriority: number,
): Promise<bigint[]> {
  const result = await pool.query<{ aid: string }>(
    `WITH newest_candidates AS (
       (SELECT state.aid, video.pubdate
        FROM video_collection_state AS state
        INNER JOIN processed_videos AS video ON video.aid = state.aid
        WHERE state.priority >= 0
          AND video.is_filtered = TRUE
          AND video.pubdate IS NOT NULL
          AND COALESCE(video.is_deleted, FALSE) = FALSE
          AND NOT (-1 = ANY(state.watch_later_managed_account_ids))
        ORDER BY video.pubdate DESC, video.aid DESC
        LIMIT ($1 * 2 / 5))
       UNION
       SELECT state.aid, video.pubdate
       FROM video_collection_state AS state
       INNER JOIN processed_videos AS video ON video.aid = state.aid
       WHERE state.aid = ANY($2::bigint[])
         AND state.priority >= 0
         AND video.is_filtered = TRUE
         AND video.pubdate IS NOT NULL
         AND COALESCE(video.is_deleted, FALSE) = FALSE
         AND NOT (-1 = ANY(state.watch_later_managed_account_ids))
     ),
     rolling_candidates AS (
       SELECT aid,
              CASE WHEN aid = ANY($2::bigint[])
                THEN (pubdate + extract(epoch FROM now())::bigint) / 2
                ELSE pubdate
              END AS pubdate_order
       FROM newest_candidates
       ORDER BY pubdate_order DESC, aid DESC
       LIMIT ($1 * 2 / 5)
     ),
     priority_candidates AS (
       SELECT aid,
              priority > 60 AS slow,
              -- No growth figure yet: the trial's placeholder interval.
              daily_delta_source = 'bootstrap' AND priority = $3
                AS unmeasured,
              priority * CASE
                WHEN aid = ANY($2::bigint[]) THEN 1
                WHEN priority <= 60 THEN 2
                ELSE 8
              END AS priority_order,
              aid <> ALL($2::bigint[]) AS unlisted
       FROM video_collection_state AS state
       WHERE priority > 0
         AND NOT (-1 = ANY(watch_later_managed_account_ids))
         AND NOT EXISTS (
           SELECT 1
           FROM rolling_candidates
           WHERE rolling_candidates.aid = state.aid
         )
       ORDER BY slow ASC, unmeasured ASC, priority_order ASC, unlisted ASC,
                aid ASC
       LIMIT ($1 * 3 / 5)
     )
     SELECT aid, 0 AS section, slow, unmeasured, priority_order, unlisted,
            NULL::bigint AS pubdate_order
     FROM priority_candidates
     UNION ALL
     SELECT aid, 1 AS section, FALSE AS slow, FALSE AS unmeasured,
            0 AS priority_order, FALSE AS unlisted, pubdate_order
     FROM rolling_candidates
     ORDER BY section ASC, slow ASC, unmeasured ASC, priority_order ASC,
              unlisted ASC, pubdate_order DESC NULLS LAST, aid ASC`,
    [targetCount, listedAids.map(String), trialPriority],
  );

  return result.rows.map((row) => BigInt(row.aid));
}

export async function syncWatchLaterSnapshot(
  pool: Pool,
  accountId: bigint,
  observedAids: bigint[],
  pidV2Metadata: ReadonlyArray<{ aid: bigint; pidV2: number }>,
  tidV2Metadata: ReadonlyArray<{ aid: bigint; tidV2: number }>,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await updateProcessedVideoMetadata(client, [
      ...pidV2Metadata,
      ...tidV2Metadata,
    ]);

    const params = [accountId.toString(), observedAids.map(String)];
    // Only rows whose membership differs, locked in aid order like the minute
    // sample write, so the two cannot deadlock.
    const changed = await client.query<{ aid: string }>(
      `SELECT aid
       FROM video_collection_state
       WHERE (aid = ANY($2::bigint[])
              AND NOT ($1::bigint = ANY(watch_later_managed_account_ids)))
          OR (aid <> ALL($2::bigint[])
              AND $1::bigint = ANY(watch_later_managed_account_ids))
       ORDER BY aid
       FOR UPDATE`,
      params,
    );
    const membershipResult = await client.query(
      `UPDATE video_collection_state
       SET watch_later_managed_account_ids = CASE
             WHEN aid = ANY($2::bigint[])
               THEN array_append(watch_later_managed_account_ids, $1::bigint)
             ELSE array_remove(watch_later_managed_account_ids, $1::bigint)
           END,
           updated_at = now()
       WHERE aid = ANY($3::bigint[])`,
      [...params, changed.rows.map((row) => row.aid)],
    );
    await client.query("COMMIT");
    return membershipResult.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
