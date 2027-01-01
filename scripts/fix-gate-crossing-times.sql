-- Rewrites video_collection_gate_crossings rows without previous_at from the
-- minute history. Run once, after `pnpm init-schema`:
--
--   PGOPTIONS='-c search_path=<schema>,public' \
--     psql "$DATABASE_URL" -f scripts/fix-gate-crossing-times.sql
--
-- A row whose aid has a minute sample below the gate and a later first one at
-- or above it gets the times and views of those two samples. Every other row is
-- deleted, because when the gate was passed is unknown: so is a row dated no
-- later than that sample below the gate, which says the gate had been reached
-- before it. Subtitle state is not touched.
--
-- The rows as they were are kept in
-- video_collection_gate_crossings_before_previous_at. It commits every 500
-- videos and can be run again after an interruption. That table is filled only
-- when it is first created: after a rollback to code that writes rows without
-- previous_at, rename it before running this again.
--
-- Undo (the trigger is off so that re-inserted rows do not queue subtitles):
--
--   BEGIN;
--   ALTER TABLE video_collection_gate_crossings
--     DISABLE TRIGGER trg_subtitle_on_gate_crossing;
--   DELETE FROM video_collection_gate_crossings
--   WHERE id IN (SELECT id FROM video_collection_gate_crossings_before_previous_at);
--   INSERT INTO video_collection_gate_crossings
--   SELECT * FROM video_collection_gate_crossings_before_previous_at
--   ON CONFLICT DO NOTHING;
--   ALTER TABLE video_collection_gate_crossings
--     ENABLE TRIGGER trg_subtitle_on_gate_crossing;
--   COMMIT;

\set ON_ERROR_STOP on
SET statement_timeout = 0;

CREATE TABLE IF NOT EXISTS video_collection_gate_crossings_before_previous_at AS
SELECT * FROM video_collection_gate_crossings WHERE previous_at IS NULL;

DO $$
DECLARE
  batch bigint[];
  last_aid bigint := 0;
  batch_corrected bigint;
  batch_removed bigint;
  corrected bigint := 0;
  removed bigint := 0;
BEGIN
  LOOP
    SELECT array_agg(aid ORDER BY aid) INTO batch
    FROM (
      SELECT DISTINCT aid
      FROM video_collection_gate_crossings
      WHERE previous_at IS NULL AND aid > last_aid
      ORDER BY aid
      LIMIT 500
    ) AS next_aids;
    EXIT WHEN batch IS NULL;
    last_aid := batch[array_upper(batch, 1)];

    WITH old AS (
      SELECT id, aid, gate_value, crossed_at
      FROM video_collection_gate_crossings
      WHERE aid = ANY(batch) AND previous_at IS NULL
    ),
    -- The first sample at or above each gate, with the sample just before it.
    -- Histories are read through the aid index.
    found AS (
      SELECT old.id, history.*
      FROM unnest(batch) AS video(aid)
      CROSS JOIN LATERAL (
        SELECT
          "time",
          "view",
          lag("time") OVER samples AS previous_time,
          lag("view") OVER samples AS previous_view,
          max("view") OVER (
            samples ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ) AS highest_before
        FROM video_minute
        WHERE video_minute.aid = video.aid AND "view" IS NOT NULL
        WINDOW samples AS (ORDER BY "time")
      ) AS history
      JOIN old
        ON old.aid = video.aid
       AND history."view" >= old.gate_value
       AND history.highest_before < old.gate_value
       AND history.previous_time < old.crossed_at
    ),
    updated AS (
      UPDATE video_collection_gate_crossings AS crossing
      SET previous_at = found.previous_time,
          previous_view = found.previous_view,
          current_view = found."view",
          crossed_at = found."time"
      FROM found
      WHERE crossing.id = found.id
      RETURNING crossing.id
    ),
    deleted AS (
      DELETE FROM video_collection_gate_crossings AS crossing
      USING old
      WHERE crossing.id = old.id
        AND NOT EXISTS (SELECT 1 FROM found WHERE found.id = old.id)
      RETURNING crossing.id
    )
    SELECT (SELECT count(*) FROM updated), (SELECT count(*) FROM deleted)
    INTO batch_corrected, batch_removed;

    corrected := corrected + batch_corrected;
    removed := removed + batch_removed;
    COMMIT;
    RAISE NOTICE 'up to aid %: % corrected, % removed so far',
      last_aid, corrected, removed;
  END LOOP;
END
$$;

SELECT
  (SELECT count(*) FROM video_collection_gate_crossings_before_previous_at) AS saved,
  (SELECT count(*) FROM video_collection_gate_crossings WHERE previous_at IS NOT NULL) AS with_both_times,
  (SELECT count(*) FROM video_collection_gate_crossings WHERE previous_at IS NULL) AS without_previous_at;
