import type { Pool } from "pg";
import type { DatabaseStats } from "../types/models/database.js";

/**
 * Get database statistics using pg_stat estimates instead of full scans.
 * Values are approximate — updated by autovacuum, typically within a few percent.
 * The filtered count uses an index-only scan for exactness.
 */
export async function getStats(pool: Pool): Promise<DatabaseStats> {
  const result = await pool.query(`
    SELECT
      (SELECT n_live_tup FROM pg_stat_user_tables WHERE schemaname = current_schema() AND relname = 'processed_videos')  AS processed_count,
      (SELECT n_live_tup FROM pg_stat_user_tables WHERE schemaname = current_schema() AND relname = 'dynamics')           AS dynamics_count,
      (SELECT n_live_tup FROM pg_stat_user_tables WHERE schemaname = current_schema() AND relname = 'discovered_users')   AS users_count,
      (SELECT COUNT(*) FROM processed_videos WHERE is_filtered = true)                  AS filtered_count
  `);

  const row = result.rows[0];

  return {
    processedVideosCount: Number(row.processed_count ?? 0),
    dynamicsCount: Number(row.dynamics_count ?? 0),
    discoveredUsersCount: Number(row.users_count ?? 0),
    filteredVideosCount: Number(row.filtered_count ?? 0),
  };
}

/**
 * How many videos of video_static were last refreshed from the daily row of
 * `date`, and how many from that row or one of the 7 days before it.
 */
export async function getDailyRefreshCoverage(
  pool: Pool,
  date: string,
): Promise<{ refreshed: number; recent: number }> {
  const result = await pool.query(
    `SELECT
       count(*) FILTER (WHERE s.last_daily_record_date = $1::date) AS refreshed,
       count(*) AS recent
     FROM video_collection_state s
     WHERE s.last_daily_record_date >= $1::date - 7
       AND EXISTS (SELECT 1 FROM video_static v WHERE v.aid = s.aid)`,
    [date],
  );
  return {
    refreshed: Number(result.rows[0].refreshed),
    recent: Number(result.rows[0].recent),
  };
}
