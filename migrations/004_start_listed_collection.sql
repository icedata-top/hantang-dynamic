-- Run once, after `--init-schema`, on a database that sampled by zone before.
-- Gives every video of video_static without a collection state row one, and
-- starts the trial of the new ones that have neither had a trial nor a daily
-- gain. Rejected and deleted videos stay out.
--
--   PGOPTIONS='-c search_path=hantang_dynamic' \
--   psql ... -v backup=listed-start.csv -f migrations/004_start_listed_collection.sql
--
-- The rows as they were go to the backup file first; use a new file name for
-- every run. had_row = f means the video had no state row. To undo:
--
--   CREATE TEMP TABLE b (aid bigint, had_row boolean, priority integer,
--     daily_delta_source text, bootstrap_until timestamptz,
--     next_minute_due_at timestamptz);
--   \copy b FROM 'listed-start.csv' WITH (FORMAT csv, HEADER)
--   DELETE FROM video_collection_state s USING b
--     WHERE s.aid = b.aid AND NOT b.had_row;
--   UPDATE video_collection_state s SET priority = b.priority,
--     daily_delta_source = b.daily_delta_source,
--     bootstrap_until = b.bootstrap_until,
--     next_minute_due_at = b.next_minute_due_at, updated_at = now()
--     FROM b WHERE s.aid = b.aid AND b.had_row;
\set ON_ERROR_STOP on

CREATE TEMP TABLE listed_start AS
SELECT v.aid, false AS had_row, NULL::integer AS priority,
       NULL::text AS daily_delta_source, NULL::timestamptz AS bootstrap_until,
       NULL::timestamptz AS next_minute_due_at
FROM video_static AS v
WHERE NOT EXISTS (
  SELECT 1 FROM video_collection_state AS s WHERE s.aid = v.aid
)
UNION ALL
-- 7 days: minute.processed_backfill_new_video_age_days
SELECT v.aid, true, s.priority, s.daily_delta_source, s.bootstrap_until,
       s.next_minute_due_at
FROM video_static AS v
JOIN video_collection_state AS s ON s.aid = v.aid
WHERE v.pubdate >= now() - interval '7 days'
  AND s.priority = 0
  AND s.bootstrap_until IS NULL
  AND s.latest_daily_delta IS NULL
  AND s.weekly_avg_daily_delta IS NULL;

CREATE INDEX ON listed_start (aid);

\o :backup
COPY listed_start TO STDOUT WITH (FORMAT csv, HEADER);
\o

DO $$
DECLARE
  batch bigint[];
  last_aid bigint := -1;
  selected bigint := 0;
  changed bigint := 0;
BEGIN
  LOOP
    batch := ARRAY(
      SELECT aid FROM listed_start WHERE aid > last_aid ORDER BY aid LIMIT 500
    );
    EXIT WHEN cardinality(batch) = 0;
    changed := changed + fn_start_video_collection(batch);
    selected := selected + cardinality(batch);
    last_aid := batch[cardinality(batch)];
    COMMIT;
  END LOOP;
  RAISE NOTICE 'listed videos selected: %, rows added or put on trial outside the daily refresh: %',
    selected, changed;
END;
$$;

SELECT count(*) AS selected,
       count(s.aid) AS with_row,
       count(*) FILTER (WHERE s.priority > 0) AS sampled,
       count(*) FILTER (WHERE s.priority > 0 AND s.daily_delta_source = 'bootstrap') AS on_trial
FROM listed_start AS b
LEFT JOIN video_collection_state AS s ON s.aid = b.aid;
