import type { Pool, QueryResult } from "pg";
import { logger } from "../../utils/logger.js";

const MISSION_BACKFILL_BATCH_SIZE = 10_000;

export async function backfillMissionIds(pool: Pool): Promise<void> {
  let processed = 0;
  let lastAid: bigint | null = null;
  while (true) {
    const result: QueryResult<{ aid: string }> = await pool.query(
      `
      WITH candidates AS (
        SELECT aid,
               CASE
                 WHEN btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013') ~ '^[+-]?[0-9]+$'
                   AND length(regexp_replace(btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013'), '^[+-]?0*', '')) <= 19
                 THEN CASE
                        WHEN btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013')::numeric BETWEEN -9223372036854775808 AND 9223372036854775807
                        THEN btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013')::bigint
                      END
               END AS mission_id
        FROM processed_videos
        WHERE mission_id IS NULL
          AND ($1::bigint IS NULL OR aid > $1::bigint)
          AND CASE
                WHEN btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013') ~ '^[+-]?[0-9]+$'
                  AND length(regexp_replace(btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013'), '^[+-]?0*', '')) <= 19
                THEN btrim(extras->>'mission_id', E' \\t\\n\\r\\f\\013')::numeric BETWEEN -9223372036854775808 AND 9223372036854775807
                ELSE FALSE
              END
        ORDER BY aid
        LIMIT ${MISSION_BACKFILL_BATCH_SIZE}
        FOR UPDATE
      )
      UPDATE processed_videos AS video
      SET mission_id = candidates.mission_id
      FROM candidates
      WHERE video.aid = candidates.aid
        AND video.mission_id IS NULL
      RETURNING video.aid
    `,
      [lastAid?.toString() ?? null],
    );
    const updated = result.rowCount ?? 0;
    if (updated === 0) break;

    for (const row of result.rows) {
      const aid = BigInt(row.aid);
      if (lastAid === null || aid > lastAid) lastAid = aid;
    }
    processed += updated;
    logger.info(`Processed-video mission backfill processed: ${processed}`);
  }
}

export async function initVideosSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS processed_videos (
      aid BIGINT PRIMARY KEY,
      bvid VARCHAR UNIQUE NOT NULL,
      pubdate BIGINT,
      title VARCHAR,
      description TEXT,
      tag TEXT,
      pic VARCHAR,
      cover43 VARCHAR,
      type_id INTEGER,
      user_id BIGINT,
      is_filtered BOOLEAN NOT NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      staff BIGINT[],
      tid_v2 INTEGER,
      dynamic TEXT,
      tag_new VARCHAR[],
      tag_ids BIGINT[],
      participle VARCHAR[],
      ctime BIGINT,
      is_deleted BOOLEAN DEFAULT FALSE,
      copyright INTEGER,
      pid_v2 INTEGER,
      mission_id BIGINT,
      extras JSONB,
      notes JSONB
    )
  `);

  await pool.query(`
    ALTER TABLE processed_videos
      ADD COLUMN IF NOT EXISTS cover43 VARCHAR,
      ADD COLUMN IF NOT EXISTS pid_v2 INTEGER,
      ADD COLUMN IF NOT EXISTS mission_id BIGINT,
      ADD COLUMN IF NOT EXISTS tag_ids BIGINT[],
      ADD COLUMN IF NOT EXISTS always_admit BOOLEAN NOT NULL DEFAULT FALSE
  `);

  // A video marked always_admit was chosen by hand: the content rules of a
  // refetch never reject it, on whichever path it is stored. One that comes
  // back after a deleted mark is sampled again.
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_processed_video_always_admit()
    RETURNS trigger AS $$
    BEGIN
      NEW.is_filtered := TRUE;
      IF TG_OP = 'UPDATE' AND OLD.is_deleted IS TRUE AND NEW.is_deleted IS NOT TRUE THEN
        UPDATE video_collection_state
        SET priority = 0,
            updated_at = now()
        WHERE aid = NEW.aid
          AND priority = -1;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
    SET search_path FROM CURRENT
  `);
  await pool.query(`
    CREATE OR REPLACE TRIGGER trg_processed_videos_always_admit
    BEFORE INSERT OR UPDATE ON processed_videos
    FOR EACH ROW
    WHEN (NEW.always_admit)
    EXECUTE FUNCTION fn_processed_video_always_admit()
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS tags (
      tag_id BIGINT PRIMARY KEY,
      tag_name TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_processed_filtered
    ON processed_videos(is_filtered)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_processed_user_stats
    ON processed_videos(user_id)
    INCLUDE (aid, is_filtered, is_deleted)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_processed_pid_v2
    ON processed_videos(pid_v2)
    WHERE pid_v2 IS NOT NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_processed_mission_id
    ON processed_videos(mission_id)
    WHERE mission_id IS NOT NULL
  `);
}
