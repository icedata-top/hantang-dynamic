import type { Pool } from "pg";
import { config } from "../../config/index.js";
import { logger } from "../../utils/logger.js";

function sqlText(value: string): string {
  return value.split("'").join("''");
}

function sqlTextArray(values: string[]): string {
  return values.map((value) => `'${sqlText(value)}'`).join(", ");
}

function sqlIntegerArray(values: number[]): string {
  return values.join(", ");
}

/**
 * Transaction-local settings (`SET LOCAL <name> = on`) that release the
 * protection of rows whose monitoring source is unknown (NULL), 'daily' or
 * 'manual'. Unset means protected. The processed_videos trigger and
 * fn_reevaluate_collection_whitelist never set them.
 */
export const COLLECTION_PROTECTION_RELEASE_SETTINGS = {
  /** Lets a tid_v2 mismatch pull out rows whose source is NULL or 'daily'. */
  pullLegacy: "hantang.allow_pull_legacy",
  /** Lets a failing formal label demote rows whose source is NULL, 'daily' or 'manual'. */
  labelDemotion: "hantang.allow_label_demotion",
} as const;

/** Reads one release setting as a boolean; unset or empty is false. */
export function protectionReleaseSettingSql(name: string): string {
  return `COALESCE(NULLIF(current_setting('${sqlText(name)}', true), '')::boolean, false)`;
}

/**
 * The inputs of the monitoring decision, each given as a SQL expression.
 * `existingPriority` is NULL when the video has no video_collection_state row.
 */
export interface CollectionDecisionInputs {
  existingPriority: string;
  existingSource: string;
  isDeleted: string;
  isFiltered: string;
  /** tid_v2 supplied by the caller; NULL, zero or negative means not supplied. */
  incomingTidV2: string;
  /** tid_v2 stored on processed_videos. */
  storedTidV2: string;
  typeId: string;
  labelContentType: string;
  labelOrigin: string;
  labeledBy: string;
  hasDailyHistory: string;
  pubdate: string;
  ctime: string;
  now: string;
  /** integer[] of whitelisted tid_v2 values. */
  tidV2List: string;
  /** integer[] of whitelisted legacy type_id values. */
  tidV1List: string;
  passingLabelContentTypes: string;
  passingLabelOrigin: string;
  passingLabelWriters: string;
  newVideoAgeDays: string;
  allowPullLegacy: string;
  allowLabelDemotion: string;
}

type LabelInputs = Pick<
  CollectionDecisionInputs,
  | "labelContentType"
  | "labelOrigin"
  | "labeledBy"
  | "passingLabelContentTypes"
  | "passingLabelOrigin"
  | "passingLabelWriters"
>;

function formalLabelPassSql(i: LabelInputs): string {
  return `COALESCE(
    (${i.labelContentType}) = ANY(${i.passingLabelContentTypes})
    AND (${i.labelOrigin}) = (${i.passingLabelOrigin})
    AND (${i.labeledBy}) = ANY(${i.passingLabelWriters}),
    false
  )`;
}

/** The monitor_source an admitted video gets: 'label' when its formal label passes. */
export function collectionAdmitSourceSql(i: LabelInputs): string {
  return `CASE WHEN ${formalLabelPassSql(i)} THEN 'label' ELSE 'whitelist' END`;
}

/**
 * The monitoring decision as one side-effect-free SQL expression. It returns
 * the outcome text that fn_upsert_collection_state_from_processed_video
 * reports, and the upsert applies exactly that outcome. In order:
 *
 * 1. deleted -> disabled; an existing -1 row is final unless the whitelist
 *    excluded it; filtered out -> disabled.
 * 2. A complete formal label that does not pass demotes the row, except rows
 *    whose source is NULL, 'daily' or 'manual' (label_demotion_blocked_protected).
 * 3. A passing formal label admits. Without any label input, the whitelist
 *    decides: a positive tid_v2 is matched against the tid_v2 list only; a
 *    zero, negative or missing tid_v2 is unknown and type_id is matched
 *    against the tid_v1 list instead. pid_v2 is not consulted.
 * 4. A known tid_v2 that is not listed pulls the row out, except rows whose
 *    source is 'label' or 'manual' (left alone) and rows whose source is NULL
 *    or 'daily' (pull_out_blocked_protected). A v1 mismatch never pulls out.
 */
export function collectionDecisionSql(i: CollectionDecisionInputs): string {
  const hasRow = `((${i.existingPriority}) IS NOT NULL)`;
  const source = `(${i.existingSource})`;
  const labelGiven = `((${i.labelContentType}) IS NOT NULL OR (${i.labelOrigin}) IS NOT NULL OR (${i.labeledBy}) IS NOT NULL)`;
  const labelComplete = `((${i.labelContentType}) IS NOT NULL AND (${i.labelOrigin}) IS NOT NULL AND (${i.labeledBy}) IS NOT NULL)`;
  const labelPass = formalLabelPassSql(i);
  const effectiveTid = `COALESCE(
    CASE WHEN (${i.incomingTidV2}) > 0 THEN (${i.incomingTidV2}) END,
    CASE WHEN (${i.storedTidV2}) > 0 THEN (${i.storedTidV2}) END
  )`;
  const v2Known = `(${effectiveTid} IS NOT NULL)`;
  const whitelistPass = `(CASE
    WHEN ${v2Known} THEN COALESCE(${effectiveTid} = ANY(${i.tidV2List}), false)
    ELSE COALESCE((${i.typeId}) = ANY(${i.tidV1List}), false)
  END)`;
  const revived = `(${hasRow} AND (${i.existingPriority}) = -1)`;
  const isNewVideo = `(to_timestamp(COALESCE(${i.pubdate}, ${i.ctime}, extract(epoch FROM ${i.now})::bigint))
    >= (${i.now}) - make_interval(days => ${i.newVideoAgeDays}))`;
  return `(CASE
    WHEN (${i.isDeleted}) IS TRUE THEN
      CASE WHEN ${hasRow} THEN 'disabled_deleted' ELSE 'ignored_deleted' END
    WHEN ${hasRow} AND (${i.existingPriority}) = -1
      AND ${source} IS DISTINCT FROM 'whitelist_excluded' THEN
      'ignored_existing_disabled'
    WHEN (${i.isFiltered}) IS FALSE THEN
      CASE WHEN ${hasRow} THEN 'disabled_filtered_out' ELSE 'ignored_filtered_out' END
    WHEN ${labelComplete} AND NOT ${labelPass} THEN
      CASE
        WHEN NOT ${hasRow} THEN 'ignored_label_demotion'
        WHEN ${source} IS NULL OR ${source} IN ('daily', 'manual') THEN
          CASE WHEN ${i.allowLabelDemotion} THEN 'disabled_label_demotion'
               ELSE 'label_demotion_blocked_protected' END
        ELSE 'disabled_label_demotion'
      END
    WHEN NOT (${labelPass} OR (NOT ${labelGiven} AND ${whitelistPass})) THEN
      CASE
        WHEN ${labelGiven} OR NOT ${v2Known} THEN 'ignored_label_not_ready'
        WHEN NOT ${hasRow} OR (${i.existingPriority}) = -1
          OR ${source} IN ('label', 'manual') THEN 'ignored_not_whitelisted'
        WHEN ${source} IS NULL OR ${source} = 'daily' THEN
          CASE WHEN ${i.allowPullLegacy} THEN 'disabled_not_whitelisted'
               ELSE 'pull_out_blocked_protected' END
        ELSE 'disabled_not_whitelisted'
      END
    WHEN (${i.hasDailyHistory}) IS TRUE THEN
      CASE WHEN ${revived} THEN 'revived_from_daily' ELSE 'refreshed_from_daily' END
    ELSE
      CASE WHEN ${revived} THEN 'revived_' ELSE '' END
      || CASE WHEN ${isNewVideo} THEN 'upserted_bootstrap' ELSE 'upserted_backfill_daily_only' END
  END)`;
}

const FORMAL_LABEL_COLUMNS = [
  "label_content_type",
  "label_origin",
  "labeled_by",
] as const;

/**
 * The formal label of a processed_videos row, read through `to_jsonb(row)` so
 * it works whether or not the label columns exist. Only a complete label (all
 * three values present) is passed on; otherwise all three are NULL, so a
 * partial label leaves the decision to the whitelist.
 */
export function completeFormalLabelSql(rowJson: string): string[] {
  const complete = FORMAL_LABEL_COLUMNS.map(
    (column) => `${rowJson} ->> '${column}' IS NOT NULL`,
  ).join(" AND ");
  return FORMAL_LABEL_COLUMNS.map(
    (column) => `CASE WHEN ${complete} THEN ${rowJson} ->> '${column}' END`,
  );
}

export async function repairInactiveVideoCollectionStates(
  pool: Pool,
): Promise<number> {
  const result = await pool.query(`
    UPDATE video_collection_state AS state
    SET priority = -1,
        next_minute_due_at = NULL,
        updated_at = now()
    FROM processed_videos AS video
    WHERE state.aid = video.aid
      AND (video.is_deleted IS TRUE OR video.is_filtered IS FALSE)
      AND (
        state.priority IS DISTINCT FROM -1
        OR state.next_minute_due_at IS NOT NULL
      )
  `);
  return result.rowCount ?? 0;
}

export async function initCollectionStateSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS video_collection_state (
      aid bigint PRIMARY KEY,
      latest_daily_delta bigint,
      weekly_avg_daily_delta numeric,
      daily_delta_source text NOT NULL,
      priority integer NOT NULL DEFAULT 0,
      bootstrap_until timestamptz,
      next_minute_due_at timestamptz,
      last_minute_success_at timestamptz,
      last_daily_record_date date,
      last_view bigint,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT chk_video_collection_daily_delta_source
        CHECK (daily_delta_source IN ('daily_delta', 'weekly_avg', 'bootstrap', 'processed_backfill')),
      CONSTRAINT chk_video_collection_priority_valid
        CHECK (priority IN (-2, -1, 0) OR priority BETWEEN 1 AND 720)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_video_collection_state_minute_due
    ON video_collection_state(next_minute_due_at, aid)
    WHERE priority > 0
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_video_collection_state_bootstrap_expire
    ON video_collection_state(bootstrap_until, aid)
    WHERE priority > 0
      AND daily_delta_source = 'bootstrap'
      AND bootstrap_until IS NOT NULL
      AND latest_daily_delta IS NULL
      AND weekly_avg_daily_delta IS NULL
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_video_collection_state_daily
    ON video_collection_state(priority, last_daily_record_date, aid)
  `);

  // Add next_gate_value column (reactive gate detection)
  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS next_gate_value bigint
  `);

  // Track when the view count last changed (= last observed Bilibili counter refresh).
  // Used by suppressed-sample advancement to predict the next refresh and
  // switch to 1-second polling right before it happens.
  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS last_view_change_at timestamptz
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS subtitle_state varchar(20) DEFAULT NULL
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS subtitle_failure_count integer NOT NULL DEFAULT 0
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS last_subtitle_error_at timestamptz
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS subtitle_last_error text
  `);

  // Why a video is (or is not) monitored:
  //   'whitelist' / 'label'  tracked by collection_whitelist or a formal label
  //   'daily'                created by the daily refresh from video_daily data
  //   'manual'               added by hand; never pulled out by the whitelist
  //   'whitelist_excluded'   dragged out because its tid_v2 is not
  //                          whitelisted (priority -1, revivable)
  //   NULL                   written before this column existed
  // Rows inserted by hand without naming a source become 'manual'. The default
  // is set after the column exists so it never relabels pre-existing rows; every
  // insert in this codebase names its source explicitly.
  await pool.query(`
    ALTER TABLE video_collection_state
    ADD COLUMN IF NOT EXISTS monitor_source text
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ALTER COLUMN monitor_source SET DEFAULT 'manual'
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    DROP CONSTRAINT IF EXISTS chk_video_collection_monitor_source
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD CONSTRAINT chk_video_collection_monitor_source
      CHECK (
        monitor_source IS NULL
        OR monitor_source IN (
          'label', 'whitelist', 'whitelist_excluded', 'manual', 'daily'
        )
      )
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    DROP CONSTRAINT IF EXISTS chk_subtitle_state
  `);

  await pool.query(`
    ALTER TABLE video_collection_state
    ADD CONSTRAINT chk_subtitle_state
      CHECK (
        subtitle_state IS NULL
        OR subtitle_state IN (
          'pending', 'has_manual', 'partial_manual', 'ai_only',
          'no_subtitle', 'skipped'
        )
      )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_video_collection_subtitle_pending_order
    ON video_collection_state(last_view DESC NULLS LAST, aid ASC)
    WHERE subtitle_state = 'pending'
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_is_subtitle_gate(
      p_gate bigint
    ) RETURNS boolean AS $$
      SELECT CASE
        WHEN p_gate IS NULL THEN false
        WHEN p_gate = 10000 THEN true
        WHEN p_gate < 1000000 AND p_gate % 100000 = 0 THEN true
        WHEN p_gate >= 1000000 AND p_gate % 1000000 = 0 THEN true
        ELSE false
      END
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_next_subtitle_state(
      p_current_state text,
      p_last_view bigint,
      p_crossed_gate bigint DEFAULT NULL
    ) RETURNS text AS $$
      SELECT CASE
        WHEN p_current_state IN ('has_manual', 'skipped') THEN p_current_state
        WHEN fn_is_subtitle_gate(p_crossed_gate)
          AND (
            p_current_state IS NULL
            OR p_current_state IN ('partial_manual', 'ai_only', 'no_subtitle')
          )
        THEN 'pending'
        WHEN p_current_state IS NULL AND COALESCE(p_last_view, 0) >= ${config.subtitle.viewThreshold} THEN 'pending'
        ELSE p_current_state
      END
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  // Bilibili view counters refresh roughly every 75 s (varies 60-90 s).
  // Polling faster than that just retrieves stale values, so the effective
  // base interval is floored to 75 s.  Only affects priority = 1
  // (60 s → 75 s); priority ≥ 2 (120 s) already exceeds the floor.
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_video_collection_interval_secs(
      p_priority integer
    ) RETURNS integer AS $$
      SELECT greatest(p_priority * 60, 75)
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_video_collection_next_due_at(
      p_aid bigint,
      p_priority integer,
      p_now timestamptz DEFAULT now()
    ) RETURNS timestamptz AS $$
      SELECT CASE
        WHEN p_priority IS NULL OR p_priority <= 0 THEN NULL
        ELSE (
          SELECT CASE WHEN cand < p_now
            THEN cand + make_interval(secs => fn_video_collection_interval_secs(p_priority))
            ELSE cand
          END
          FROM (
            SELECT to_timestamp(
              floor(extract(epoch FROM p_now) / fn_video_collection_interval_secs(p_priority))
                * fn_video_collection_interval_secs(p_priority)
            ) + make_interval(mins => (abs(p_aid) % p_priority)::integer) AS cand
          ) t
        )
      END
    $$ LANGUAGE sql STABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_video_collection_priority(
      p_daily_delta numeric,
      p_target_delta_per_sample integer DEFAULT ${config.minute.targetDeltaPerSample},
      p_target_delta_lower integer DEFAULT ${config.minute.targetDeltaLower},
      p_target_delta_upper integer DEFAULT ${config.minute.targetDeltaUpper},
      p_min_positive_priority integer DEFAULT ${config.minute.minPositivePriority},
      p_max_positive_priority integer DEFAULT ${config.minute.maxPositivePriority}
    ) RETURNS integer AS $$
      SELECT CASE
        WHEN p_daily_delta IS NULL OR p_daily_delta <= 0 THEN 0
        ELSE least(
          greatest(
            round(
              least(
                greatest(p_target_delta_per_sample, p_target_delta_lower),
                p_target_delta_upper
              ) * 1440.0 / p_daily_delta
            )::integer,
            p_min_positive_priority
          ),
          p_max_positive_priority
        )
      END
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_video_collection_priority(
      p_daily_delta bigint,
      p_target_delta_per_sample integer DEFAULT ${config.minute.targetDeltaPerSample},
      p_target_delta_lower integer DEFAULT ${config.minute.targetDeltaLower},
      p_target_delta_upper integer DEFAULT ${config.minute.targetDeltaUpper},
      p_min_positive_priority integer DEFAULT ${config.minute.minPositivePriority},
      p_max_positive_priority integer DEFAULT ${config.minute.maxPositivePriority}
    ) RETURNS integer AS $$
      SELECT CASE
        WHEN p_daily_delta IS NULL OR p_daily_delta <= 0 THEN 0
        ELSE least(
          greatest(
            round(
              least(
                greatest(p_target_delta_per_sample, p_target_delta_lower),
                p_target_delta_upper
              ) * 1440e0 / p_daily_delta
            )::integer,
            p_min_positive_priority
          ),
          p_max_positive_priority
        )
      END
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_video_collection_priority(
      p_daily_delta numeric
    ) RETURNS integer AS $$
      SELECT fn_video_collection_priority(
        p_daily_delta,
        ${config.minute.targetDeltaPerSample},
        ${config.minute.targetDeltaLower},
        ${config.minute.targetDeltaUpper},
        ${config.minute.minPositivePriority},
        ${config.minute.maxPositivePriority}
      )
    $$ LANGUAGE sql IMMUTABLE PARALLEL SAFE
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_refresh_video_collection_state_from_daily(
      p_aids bigint[] DEFAULT NULL,
      p_now timestamptz DEFAULT now(),
      p_target_delta_per_sample integer DEFAULT ${config.minute.targetDeltaPerSample},
      p_target_delta_lower integer DEFAULT ${config.minute.targetDeltaLower},
      p_target_delta_upper integer DEFAULT ${config.minute.targetDeltaUpper},
      p_min_positive_priority integer DEFAULT ${config.minute.minPositivePriority},
      p_max_positive_priority integer DEFAULT ${config.minute.maxPositivePriority},
      p_business_timezone text DEFAULT '${sqlText(config.minute.collectionBusinessTimezone)}'
    ) RETURNS integer AS $$
    DECLARE
      changed_count integer;
      v_today          date;
      v_yesterday      date;
      v_two_days_ago   date;
      v_seven_days_ago date;
      v_eight_days_ago date;
    BEGIN
      v_today          := (p_now AT TIME ZONE p_business_timezone)::date;
      v_yesterday      := v_today - 1;
      v_two_days_ago   := v_today - 2;
      v_seven_days_ago := v_today - 7;
      v_eight_days_ago := v_today - 8;

      SET LOCAL work_mem = '256MB';

      IF p_aids IS NOT NULL THEN
        PERFORM 1
        FROM video_collection_state
        WHERE aid = ANY(p_aids)
        ORDER BY aid
        FOR UPDATE;
      END IF;

      WITH daily_snapshot AS (
        SELECT vd.aid, vd.record_date, vd."view"::bigint AS vw
        FROM video_daily vd
        WHERE vd.record_date IN (
            v_today, v_yesterday, v_two_days_ago, v_seven_days_ago, v_eight_days_ago
          )
          AND p_aids IS NULL

        UNION ALL

        SELECT vd.aid, vd.record_date, vd."view"::bigint
        FROM unnest(p_aids) AS req(aid)
        JOIN video_daily vd
          ON vd.aid = req.aid
         AND vd.record_date IN (
            v_today, v_yesterday, v_two_days_ago, v_seven_days_ago, v_eight_days_ago
          )
        WHERE p_aids IS NOT NULL
      ),
      measured AS (
        SELECT
          agg.aid,
          agg.record_date,
          agg.current_view,
          agg.previous_view,
          agg.seven_day_view,
          CASE WHEN agg.previous_view IS NOT NULL
            THEN greatest(agg.current_view - agg.previous_view, 0)
          END AS daily_delta,
          CASE WHEN agg.seven_day_view IS NOT NULL
            THEN greatest(agg.current_view - agg.seven_day_view, 0) / 7
          END AS weekly_delta
        FROM (
          -- A video without a view count for today is measured from
          -- yesterday's row, against the baselines of that date.
          SELECT
            v.aid,
            CASE WHEN v.today IS NOT NULL THEN v_today          ELSE v_yesterday      END AS record_date,
            CASE WHEN v.today IS NOT NULL THEN v.today          ELSE v.yesterday      END AS current_view,
            CASE WHEN v.today IS NOT NULL THEN v.yesterday      ELSE v.two_days_ago   END AS previous_view,
            CASE WHEN v.today IS NOT NULL THEN v.seven_days_ago ELSE v.eight_days_ago END AS seven_day_view
          FROM (
            SELECT
              ds.aid,
              max(ds.vw) FILTER (WHERE ds.record_date = v_today)          AS today,
              max(ds.vw) FILTER (WHERE ds.record_date = v_yesterday)      AS yesterday,
              max(ds.vw) FILTER (WHERE ds.record_date = v_two_days_ago)   AS two_days_ago,
              max(ds.vw) FILTER (WHERE ds.record_date = v_seven_days_ago) AS seven_days_ago,
              max(ds.vw) FILTER (WHERE ds.record_date = v_eight_days_ago) AS eight_days_ago
            FROM daily_snapshot ds
            GROUP BY ds.aid
          ) v
          WHERE v.today IS NOT NULL OR v.yesterday IS NOT NULL
        ) agg
      ),
      calculated AS (
        SELECT
          m.aid,
          m.record_date,
          m.daily_delta  AS latest_daily_delta,
          m.weekly_delta AS weekly_avg_daily_delta,
          CASE
            WHEN m.daily_delta  IS NOT NULL THEN 'daily_delta'
            WHEN m.weekly_delta IS NOT NULL THEN 'weekly_avg'
            ELSE 'processed_backfill'
          END AS daily_delta_source,
          CASE
            WHEN video.is_deleted IS TRUE OR video.is_filtered IS FALSE THEN -1
            WHEN m.seven_day_view IS NOT NULL AND m.current_view = m.seven_day_view THEN -2
            WHEN COALESCE(m.daily_delta, 0) > 100 THEN
              fn_video_collection_priority(
                m.daily_delta,
                p_target_delta_per_sample, p_target_delta_lower,
                p_target_delta_upper, p_min_positive_priority, p_max_positive_priority)
            WHEN COALESCE(m.weekly_delta, 0) >= 100 THEN
              fn_video_collection_priority(
                m.weekly_delta,
                p_target_delta_per_sample, p_target_delta_lower,
                p_target_delta_upper, p_min_positive_priority, p_max_positive_priority)
            WHEN m.seven_day_view IS NOT NULL AND m.current_view > m.seven_day_view THEN 0
            ELSE 0
          END AS priority,
          m.current_view AS last_view,
          m.previous_view,
          fn_video_collection_next_gate_value(m.current_view) AS next_gate_value,
          fn_video_collection_crossed_gate_value(m.previous_view, m.current_view) AS crossed_gate
        FROM measured m
        LEFT JOIN processed_videos AS video ON video.aid = m.aid
      ),
      -- Record daily-level gate crossings.
      -- For minute-sampled videos the minute trigger usually records crossings
      -- first; ON CONFLICT (aid, gate_value) DO NOTHING deduplicates.
      -- No JOIN on video_collection_state — the state row may not exist yet
      -- for new videos (the main INSERT below creates it).
      daily_crossings AS (
        INSERT INTO video_collection_gate_crossings (
          aid, gate_value, previous_view, current_view, crossed_at
        )
        SELECT
          c.aid,
          c.crossed_gate,
          c.previous_view,
          c.last_view,
          p_now
        FROM calculated c
        WHERE c.crossed_gate IS NOT NULL
        ORDER BY c.aid
        ON CONFLICT (aid, gate_value) DO NOTHING
        RETURNING aid
      )
      INSERT INTO video_collection_state (
        aid, latest_daily_delta, weekly_avg_daily_delta, daily_delta_source,
        priority, next_minute_due_at, last_daily_record_date, last_view,
        next_gate_value, subtitle_state, monitor_source, updated_at
      )
      SELECT
        c.aid, c.latest_daily_delta, c.weekly_avg_daily_delta, c.daily_delta_source,
        c.priority,
        CASE WHEN c.priority > 0
          THEN fn_video_collection_next_due_at(c.aid, c.priority, p_now)
        END,
        c.record_date,
        c.last_view,
        c.next_gate_value,
        fn_next_subtitle_state(NULL, c.last_view, c.crossed_gate),
        'daily',
        p_now
      FROM calculated c
      ORDER BY c.aid
      ON CONFLICT (aid) DO UPDATE SET
        latest_daily_delta     = EXCLUDED.latest_daily_delta,
        weekly_avg_daily_delta = EXCLUDED.weekly_avg_daily_delta,
        daily_delta_source = CASE
          WHEN EXCLUDED.latest_daily_delta IS NULL
           AND EXCLUDED.weekly_avg_daily_delta IS NULL
          THEN video_collection_state.daily_delta_source
          ELSE EXCLUDED.daily_delta_source
        END,
        priority = CASE
          WHEN video_collection_state.priority = -1 OR EXCLUDED.priority = -1 THEN -1
          -- No gain figure yet: nothing to calculate from, so a row that is
          -- being sampled stays as it is (the trial of a new video).
          WHEN EXCLUDED.latest_daily_delta IS NULL
           AND EXCLUDED.weekly_avg_daily_delta IS NULL
           AND video_collection_state.priority > 0
          THEN video_collection_state.priority
          ELSE EXCLUDED.priority
        END,
        next_minute_due_at = CASE
          WHEN video_collection_state.priority = -1 OR EXCLUDED.priority = -1 THEN NULL
          WHEN EXCLUDED.latest_daily_delta IS NULL
           AND EXCLUDED.weekly_avg_daily_delta IS NULL
           AND video_collection_state.priority > 0
          THEN video_collection_state.next_minute_due_at
          WHEN EXCLUDED.priority > 0
           AND (video_collection_state.next_minute_due_at IS NULL
             OR video_collection_state.priority IS DISTINCT FROM EXCLUDED.priority)
          THEN EXCLUDED.next_minute_due_at
          WHEN EXCLUDED.priority > 0 THEN video_collection_state.next_minute_due_at
          ELSE NULL
        END,
        bootstrap_until = CASE
          WHEN EXCLUDED.latest_daily_delta IS NOT NULL
            OR EXCLUDED.weekly_avg_daily_delta IS NOT NULL
          THEN NULL
          ELSE video_collection_state.bootstrap_until
        END,
        last_daily_record_date = EXCLUDED.last_daily_record_date,
        last_view              = COALESCE(greatest(EXCLUDED.last_view, video_collection_state.last_view), EXCLUDED.last_view, video_collection_state.last_view),
        next_gate_value        = CASE
          WHEN EXCLUDED.last_view >= COALESCE(video_collection_state.last_view, 0)
          THEN EXCLUDED.next_gate_value
          ELSE video_collection_state.next_gate_value
        END,
        subtitle_state         = fn_next_subtitle_state(
          video_collection_state.subtitle_state,
          COALESCE(greatest(EXCLUDED.last_view, video_collection_state.last_view), EXCLUDED.last_view, video_collection_state.last_view),
          -- The gate this row crossed, from its own values. Looking it up in
          -- calculated would scan the whole batch once per conflicting row.
          fn_video_collection_crossed_gate_value(
            EXCLUDED.last_view - EXCLUDED.latest_daily_delta, EXCLUDED.last_view
          )
        ),
        updated_at             = p_now;

      GET DIAGNOSTICS changed_count = ROW_COUNT;
      RETURN changed_count;
    END;
    $$ LANGUAGE plpgsql PARALLEL SAFE
  `);

  await pool.query(`
    DROP FUNCTION IF EXISTS fn_refresh_video_collection_state_from_daily(bigint[], timestamptz)
  `);

  // The decision itself is a side-effect-free function; the upsert below only
  // gathers its inputs and applies the verdict.
  const decisionParameters = {
    existingPriority: "p_existing_priority",
    existingSource: "p_existing_source",
    isDeleted: "p_is_deleted",
    isFiltered: "p_is_filtered",
    incomingTidV2: "p_incoming_tid_v2",
    storedTidV2: "p_stored_tid_v2",
    typeId: "p_type_id",
    labelContentType: "p_label_content_type",
    labelOrigin: "p_label_origin",
    labeledBy: "p_labeled_by",
    hasDailyHistory: "p_has_daily_history",
    pubdate: "p_pubdate",
    ctime: "p_ctime",
    now: "p_now",
    tidV2List: "p_tid_v2_list",
    tidV1List: "p_tid_v1_list",
    passingLabelContentTypes: "p_passing_label_content_types",
    passingLabelOrigin: "p_passing_label_origin",
    passingLabelWriters: "p_passing_label_writers",
    newVideoAgeDays: "p_new_video_age_days",
    allowPullLegacy: protectionReleaseSettingSql(
      COLLECTION_PROTECTION_RELEASE_SETTINGS.pullLegacy,
    ),
    allowLabelDemotion: protectionReleaseSettingSql(
      COLLECTION_PROTECTION_RELEASE_SETTINGS.labelDemotion,
    ),
  } satisfies CollectionDecisionInputs;

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_collection_state_decision(
      p_existing_priority integer,
      p_existing_source text,
      p_is_deleted boolean,
      p_is_filtered boolean,
      p_incoming_tid_v2 integer,
      p_stored_tid_v2 integer,
      p_type_id integer,
      p_label_content_type text,
      p_label_origin text,
      p_labeled_by text,
      p_has_daily_history boolean,
      p_pubdate bigint,
      p_ctime bigint,
      p_now timestamptz,
      p_tid_v2_list integer[],
      p_tid_v1_list integer[],
      p_passing_label_content_types text[],
      p_passing_label_origin text,
      p_passing_label_writers text[],
      p_new_video_age_days integer
    ) RETURNS text AS $$
      SELECT ${collectionDecisionSql(decisionParameters)}
    $$ LANGUAGE sql STABLE
  `);

  const upsertDecisionCall = `fn_collection_state_decision(
        existing_priority,
        existing_source,
        p_is_deleted,
        p_is_filtered,
        p_tid_v2,
        stored_tid,
        stored_type,
        p_label_content_type,
        p_label_origin,
        p_labeled_by,
        has_daily_history,
        p_pubdate,
        p_ctime,
        p_now,
        tid_v2_list,
        tid_v1_list,
        p_bootstrap_label_content_types,
        p_bootstrap_label_origin,
        p_bootstrap_label_writers,
        p_processed_backfill_new_video_age_days
      )`;

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_upsert_collection_state_from_processed_video(
      p_aid bigint,
      p_pubdate bigint DEFAULT NULL,
      p_ctime bigint DEFAULT NULL,
      p_tid_v2 integer DEFAULT NULL,
      p_label_content_type text DEFAULT NULL,
      p_label_origin text DEFAULT NULL,
      p_labeled_by text DEFAULT NULL,
      p_is_deleted boolean DEFAULT false,
      p_is_filtered boolean DEFAULT NULL,
      p_now timestamptz DEFAULT now(),
      p_bootstrap_priority integer DEFAULT ${config.minute.bootstrapPriority},
      p_bootstrap_ttl_hours integer DEFAULT ${config.minute.bootstrapTtlHours},
      p_bootstrap_label_content_types text[] DEFAULT ARRAY[${sqlTextArray(config.whitelist.minuteBootstrap.labelContentTypes)}]::text[],
      p_bootstrap_label_origin text DEFAULT '${sqlText(config.whitelist.minuteBootstrap.labelOrigin)}',
      p_bootstrap_label_writers text[] DEFAULT ARRAY[${sqlTextArray(config.whitelist.minuteBootstrap.labelWriters)}]::text[],
      p_bootstrap_tid_v2_allowlist integer[] DEFAULT ARRAY[${sqlIntegerArray(config.whitelist.minuteBootstrap.tidV2)}]::integer[],
      p_processed_backfill_new_video_age_days integer DEFAULT ${config.minute.processedBackfillNewVideoAgeDays}
    ) RETURNS text AS $$
    DECLARE
      existing_priority integer;
      existing_source text;
      stored_tid integer;
      stored_type integer;
      tid_v2_list integer[];
      tid_v1_list integer[];
      has_daily_history boolean := false;
      refresh_count integer;
      revived boolean;
      new_source text;
      outcome text;
    BEGIN
      IF p_aid IS NULL OR p_aid < 0 THEN
        RETURN 'ignored_invalid_aid';
      END IF;

      -- No state row leaves existing_priority NULL, which the decision reads
      -- as "not monitored yet".
      SELECT priority, monitor_source
      INTO existing_priority, existing_source
      FROM video_collection_state
      WHERE aid = p_aid;

      -- The caller's tid_v2 wins, but a missing or zero one falls back to the
      -- stored value. pid_v2 never takes part in the decision.
      -- (p_bootstrap_tid_v2_allowlist is kept only so existing callers and the
      -- 10-argument wrapper still bind.)
      SELECT tid_v2, type_id
      INTO stored_tid, stored_type
      FROM processed_videos
      WHERE aid = p_aid;

      tid_v2_list := ARRAY(
        SELECT value FROM collection_whitelist WHERE kind = 'tid_v2'
      );
      tid_v1_list := ARRAY(
        SELECT value FROM collection_whitelist WHERE kind = 'tid_v1'
      );

      outcome := ${upsertDecisionCall};

      -- Daily history only changes how an admitted video enters, so the
      -- video_daily lookup is skipped for every other verdict.
      IF outcome LIKE '%upserted_%' THEN
        SELECT EXISTS (
          SELECT 1 FROM video_daily WHERE aid = p_aid
        ) INTO has_daily_history;
        IF has_daily_history THEN
          outcome := ${upsertDecisionCall};
        END IF;
      END IF;

      IF outcome IN ('disabled_deleted', 'disabled_filtered_out') THEN
        UPDATE video_collection_state
        SET priority = -1,
            next_minute_due_at = NULL,
            updated_at = p_now
        WHERE aid = p_aid;
      ELSIF outcome = 'disabled_label_demotion' THEN
        UPDATE video_collection_state
        SET priority = -1,
            next_minute_due_at = NULL,
            monitor_source = NULL,
            updated_at = p_now
        WHERE aid = p_aid;
      ELSIF outcome = 'disabled_not_whitelisted' THEN
        UPDATE video_collection_state
        SET priority = -1,
            next_minute_due_at = NULL,
            monitor_source = 'whitelist_excluded',
            updated_at = p_now
        WHERE aid = p_aid;
      END IF;

      IF outcome NOT LIKE '%upserted_%' AND outcome NOT LIKE '%_from_daily' THEN
        RETURN outcome;
      END IF;

      new_source := ${collectionAdmitSourceSql({
        labelContentType: "p_label_content_type",
        labelOrigin: "p_label_origin",
        labeledBy: "p_labeled_by",
        passingLabelContentTypes: "p_bootstrap_label_content_types",
        passingLabelOrigin: "p_bootstrap_label_origin",
        passingLabelWriters: "p_bootstrap_label_writers",
      })};
      revived := outcome LIKE 'revived_%';

      IF revived THEN
        -- Only whitelist-excluded rows get here: the whitelist now admits the
        -- video, so reset the row and let the normal flow re-enter it.
        UPDATE video_collection_state
        SET priority = 0,
            next_minute_due_at = NULL,
            bootstrap_until = NULL,
            monitor_source = NULL,
            updated_at = p_now
        WHERE aid = p_aid;
      END IF;

      IF has_daily_history THEN
        SELECT fn_refresh_video_collection_state_from_daily(ARRAY[p_aid], p_now)
        INTO refresh_count;
        UPDATE video_collection_state
        SET monitor_source = CASE
              WHEN monitor_source IN ('label', 'manual') THEN monitor_source
              ELSE new_source
            END
        WHERE aid = p_aid;
        RETURN outcome;
      END IF;

      INSERT INTO video_collection_state (
        aid,
        daily_delta_source,
        priority,
        bootstrap_until,
        next_minute_due_at,
        subtitle_state,
        monitor_source,
        updated_at
      )
      VALUES (
        p_aid,
        CASE WHEN outcome LIKE '%upserted_bootstrap' THEN 'bootstrap' ELSE 'processed_backfill' END,
        CASE WHEN outcome LIKE '%upserted_bootstrap' THEN p_bootstrap_priority ELSE 0 END,
        CASE
          WHEN outcome LIKE '%upserted_bootstrap' THEN p_now + make_interval(hours => least(p_bootstrap_ttl_hours, 55))
          ELSE NULL
        END,
        CASE
          WHEN outcome LIKE '%upserted_bootstrap' THEN fn_video_collection_next_due_at(p_aid, p_bootstrap_priority, p_now)
          ELSE NULL
        END,
        NULL,
        new_source,
        p_now
      )
      ON CONFLICT (aid) DO UPDATE SET
        daily_delta_source = CASE
          WHEN video_collection_state.daily_delta_source = 'bootstrap'
            OR video_collection_state.daily_delta_source = 'processed_backfill'
          THEN EXCLUDED.daily_delta_source
          ELSE video_collection_state.daily_delta_source
        END,
        priority = CASE
          WHEN video_collection_state.priority = -1 THEN -1
          WHEN revived THEN EXCLUDED.priority
          ELSE video_collection_state.priority
        END,
        bootstrap_until = CASE
          WHEN revived THEN EXCLUDED.bootstrap_until
          ELSE COALESCE(video_collection_state.bootstrap_until, EXCLUDED.bootstrap_until)
        END,
        next_minute_due_at = CASE
          WHEN revived THEN EXCLUDED.next_minute_due_at
          ELSE COALESCE(video_collection_state.next_minute_due_at, EXCLUDED.next_minute_due_at)
        END,
        subtitle_state = video_collection_state.subtitle_state,
        monitor_source = CASE
          WHEN video_collection_state.monitor_source IN ('label', 'manual')
          THEN video_collection_state.monitor_source
          ELSE EXCLUDED.monitor_source
        END,
        updated_at = p_now;

      RETURN outcome;
    END;
    $$ LANGUAGE plpgsql
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_upsert_collection_state_from_processed_video(
      p_aid bigint,
      p_pubdate bigint,
      p_ctime bigint,
      p_tid_v2 integer,
      p_label_content_type text,
      p_label_origin text,
      p_labeled_by text,
      p_is_deleted boolean,
      p_is_filtered boolean,
      p_now timestamptz
    ) RETURNS text AS $$
    BEGIN
      RETURN fn_upsert_collection_state_from_processed_video(
        p_aid,
        p_pubdate,
        p_ctime,
        p_tid_v2,
        p_label_content_type,
        p_label_origin,
        p_labeled_by,
        p_is_deleted,
        p_is_filtered,
        p_now,
        ${config.minute.bootstrapPriority},
        ${config.minute.bootstrapTtlHours},
        ARRAY[${sqlTextArray(config.whitelist.minuteBootstrap.labelContentTypes)}]::text[],
        '${sqlText(config.whitelist.minuteBootstrap.labelOrigin)}',
        ARRAY[${sqlTextArray(config.whitelist.minuteBootstrap.labelWriters)}]::text[],
        ARRAY[${sqlIntegerArray(config.whitelist.minuteBootstrap.tidV2)}]::integer[],
        ${config.minute.processedBackfillNewVideoAgeDays}
      );
    END;
    $$ LANGUAGE plpgsql
  `);

  // The database, not application code, keeps monitoring in step with
  // processed_videos: a new video, or a change to its type_id, tid_v2, pid_v2,
  // is_filtered or is_deleted, re-evaluates it against collection_whitelist.
  // Both functions below call the upsert with nine arguments on purpose: ten
  // would also match the ten-argument wrapper and be rejected as ambiguous.
  // They pass the row's formal label when an external classifier added the
  // label columns and all three are set (see completeFormalLabelSql). They
  // never set the protection release settings, so legacy, daily and manual
  // rows stay protected.
  const triggerLabel = completeFormalLabelSql("row_data");
  const reevaluateLabel = completeFormalLabelSql("to_jsonb(video)");
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_processed_video_collection_state()
    RETURNS trigger AS $$
    DECLARE
      row_data jsonb := to_jsonb(NEW);
    BEGIN
      PERFORM fn_upsert_collection_state_from_processed_video(
        NEW.aid,
        NEW.pubdate,
        NEW.ctime,
        NEW.tid_v2,
        ${triggerLabel[0]},
        ${triggerLabel[1]},
        ${triggerLabel[2]},
        COALESCE(NEW.is_deleted, false),
        NEW.is_filtered
      );
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  await pool.query(`
    DROP TRIGGER IF EXISTS trg_processed_video_collection_state
    ON processed_videos
  `);

  await pool.query(`
    CREATE TRIGGER trg_processed_video_collection_state
      AFTER INSERT ON processed_videos
      FOR EACH ROW
      EXECUTE FUNCTION fn_processed_video_collection_state()
  `);

  await pool.query(`
    DROP TRIGGER IF EXISTS trg_processed_video_collection_state_update
    ON processed_videos
  `);

  await pool.query(`
    CREATE TRIGGER trg_processed_video_collection_state_update
      AFTER UPDATE OF aid, type_id, tid_v2, pid_v2, is_filtered, is_deleted
      ON processed_videos
      FOR EACH ROW
      WHEN (
        OLD.aid IS DISTINCT FROM NEW.aid
        OR OLD.type_id IS DISTINCT FROM NEW.type_id
        OR OLD.tid_v2 IS DISTINCT FROM NEW.tid_v2
        OR OLD.pid_v2 IS DISTINCT FROM NEW.pid_v2
        OR OLD.is_filtered IS DISTINCT FROM NEW.is_filtered
        OR OLD.is_deleted IS DISTINCT FROM NEW.is_deleted
      )
      EXECUTE FUNCTION fn_processed_video_collection_state()
  `);

  // On demand only: applies the current whitelist and labels to the stored
  // videos in p_aids. Nothing calls it automatically. Use the batched
  // `pnpm reevaluate-collection` command (dry run first) rather than calling
  // it directly. Without p_aids it evaluates every row of processed_videos in
  // one statement and one transaction.
  //
  // Each video is read again right before it is evaluated, so a change
  // committed while a long call runs is not overwritten with older values.
  // Returns one row per outcome; an admission of a video that had no state row
  // before is reported with the prefix 'new_'.
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_reevaluate_collection_whitelist(
      p_aids bigint[] DEFAULT NULL
    ) RETURNS TABLE (outcome text, videos bigint) AS $$
    DECLARE
      video_aid bigint;
      video processed_videos%ROWTYPE;
      had_state boolean;
      result text;
      counts jsonb := '{}'::jsonb;
    BEGIN
      FOR video_aid IN
        SELECT candidate.aid
        FROM processed_videos AS candidate
        WHERE p_aids IS NULL OR candidate.aid = ANY(p_aids)
        ORDER BY candidate.aid
      LOOP
        SELECT * INTO video FROM processed_videos WHERE aid = video_aid;
        CONTINUE WHEN NOT FOUND;

        had_state := EXISTS (
          SELECT 1 FROM video_collection_state WHERE aid = video_aid
        );
        result := fn_upsert_collection_state_from_processed_video(
          video.aid,
          video.pubdate,
          video.ctime,
          video.tid_v2,
          ${reevaluateLabel[0]},
          ${reevaluateLabel[1]},
          ${reevaluateLabel[2]},
          COALESCE(video.is_deleted, false),
          video.is_filtered
        );
        IF NOT had_state AND result IN (
          'upserted_bootstrap', 'upserted_backfill_daily_only', 'refreshed_from_daily'
        ) THEN
          result := 'new_' || result;
        END IF;
        counts := jsonb_set(
          counts,
          ARRAY[result],
          to_jsonb(COALESCE((counts ->> result)::bigint, 0) + 1)
        );
      END LOOP;

      RETURN QUERY
      SELECT counted.key, counted.value::bigint
      FROM jsonb_each_text(counts) AS counted
      ORDER BY counted.key;
    END;
    $$ LANGUAGE plpgsql
  `);

  // For the dynamic-sleep handler loop: find the nearest *future* due time.
  // Returns NULL if no active videos exist (or all are already past-due).
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_next_minute_due_at(
      p_now timestamptz DEFAULT now()
    ) RETURNS timestamptz AS $$
      SELECT min(next_minute_due_at)
      FROM video_collection_state
      WHERE priority > 0
        AND next_minute_due_at IS NOT NULL
        AND next_minute_due_at > p_now
    $$ LANGUAGE sql STABLE
  `);

  await pool.query(`
    DROP FUNCTION IF EXISTS fn_advance_failed_minute_videos(bigint[], timestamptz)
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_advance_failed_minute_videos(
      p_aids bigint[],
      p_attempt_started_at timestamptz,
      p_now timestamptz DEFAULT now()
    ) RETURNS integer AS $$
    DECLARE
      advanced_count integer;
    BEGIN
      UPDATE video_collection_state s
      SET next_minute_due_at = fn_video_collection_next_due_at(
            s.aid,
            s.priority,
            greatest(
              p_now + interval '1 second',
              s.next_minute_due_at + make_interval(secs => fn_video_collection_interval_secs(s.priority))
            )
          ),
          updated_at = p_now
      WHERE s.aid = ANY(p_aids)
        AND s.priority > 0
        AND s.next_minute_due_at IS NOT NULL
        AND (
          s.last_minute_success_at IS NULL
          OR s.last_minute_success_at < p_attempt_started_at
        );

      GET DIAGNOSTICS advanced_count = ROW_COUNT;
      RETURN advanced_count;
    END;
    $$ LANGUAGE plpgsql
  `);

  // Advance scheduling and latest-observation state for valid samples omitted
  // from the sparse video_minute history.
  // Three scheduling phases:
  //   1. Normal: maintain current interval
  //   2. Pre-burst: jump to predicted burst window start
  //   3. Burst: 1-second polling to catch exact Bilibili refresh second
  await pool.query(`
    DROP FUNCTION IF EXISTS fn_advance_unchanged_minute_videos(bigint[], timestamptz)
  `);
  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_advance_suppressed_minute_samples(
      p_aids bigint[],
      p_times timestamptz[],
      p_views bigint[]
    ) RETURNS integer AS $$
    DECLARE
      advanced_count integer;
    BEGIN
      WITH observations AS (
        SELECT *
        FROM unnest(p_aids, p_times, p_views) AS observation(aid, observed_at, observed_view)
      ),
      state_data AS (
        SELECT
          s.aid,
          o.observed_at,
          o.observed_view,
          o.observed_view IS DISTINCT FROM s.last_view AS view_changed,
          COALESCE(extract(epoch from o.observed_at - s.last_view_change_at), 9999)::numeric
            AS secs_since_change,
          fn_video_collection_next_due_at(
            s.aid,
            s.priority,
            o.observed_at + interval '1 second'
          ) AS normal_due_at,
          s.last_view_change_at + interval '55 seconds'
            AS burst_start,
          -- A video is "near gate" only when the next gate is reachable
          -- within roughly the next 2 Bilibili refresh cycles (~150 s of view
          -- growth).  The old check (next_gate_value > last_view) was true
          -- for virtually every video, causing all of them to enter 1-second
          -- burst polling for ~65 s out of every ~75 s refresh cycle.
          (s.next_gate_value IS NOT NULL
            AND s.last_view IS NOT NULL
            AND s.next_gate_value > s.last_view
            AND COALESCE(s.latest_daily_delta, 0) > 0
            AND (s.next_gate_value - s.last_view)
                <= s.latest_daily_delta::numeric * 150 / 86400
          ) AS near_gate
        FROM video_collection_state s
        JOIN observations o ON o.aid = s.aid
        WHERE s.priority > 0
          AND s.next_minute_due_at IS NOT NULL
          AND (s.last_minute_success_at IS NULL
            OR o.observed_at > s.last_minute_success_at)
      )
      UPDATE video_collection_state s
      SET next_minute_due_at = CASE
            -- Phase 3: In burst window (55-120s since last Bilibili refresh).
            -- 1-second polling to capture the exact refresh second.
            -- Bilibili refresh varies ~60-90s; cap at 120s to handle outliers.
            WHEN NOT d.view_changed
             AND d.near_gate
             AND d.secs_since_change >= 55
             AND d.secs_since_change < 120
            THEN d.observed_at + interval '1 second'

            -- Phase 2: Burst window starts before next maintain-interval sample.
            -- Jump directly to burst start instead of waiting.
            WHEN NOT d.view_changed
             AND d.near_gate
             AND d.burst_start > d.observed_at
             AND d.burst_start < d.normal_due_at
            THEN d.burst_start

            -- Phase 1: Normal grid-aligned schedule.
            ELSE d.normal_due_at
          END,
          last_minute_success_at = d.observed_at,
          last_view = d.observed_view,
          last_view_change_at = CASE
            WHEN d.view_changed THEN d.observed_at
            ELSE s.last_view_change_at
          END,
          updated_at = d.observed_at
      FROM state_data d
      WHERE s.aid = d.aid
        AND (s.last_minute_success_at IS NULL
          OR d.observed_at > s.last_minute_success_at);

      GET DIAGNOSTICS advanced_count = ROW_COUNT;
      RETURN advanced_count;
    END;
    $$ LANGUAGE plpgsql
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_apply_video_minute_collection_update()
    RETURNS trigger AS $$
    BEGIN
      PERFORM 1
      FROM video_collection_state AS state
      JOIN (
        SELECT DISTINCT aid
        FROM new_video_minute_rows
      ) AS affected ON affected.aid = state.aid
      ORDER BY state.aid
      FOR UPDATE OF state;

      WITH latest_rows AS (
        SELECT DISTINCT ON (aid)
          aid,
          "time",
          "view"::bigint AS latest_view
        FROM new_video_minute_rows
        ORDER BY aid, "time" DESC
      ),
      computed AS (
        SELECT
          s.aid,
          l."time",
          l.latest_view,
          s.next_gate_value,
          p.previous_view,
          p.previous_time,
          -- Seconds since last sample
          COALESCE(extract(epoch from l."time" - p.previous_time), 0)::numeric
            AS sample_secs,
          -- View delta since last sample
          greatest(l.latest_view - COALESCE(p.previous_view, l.latest_view), 0)
            AS delta,
          -- Distance to next gate (NULL if no gate or already crossed)
          CASE WHEN s.next_gate_value IS NOT NULL
                AND l.latest_view < s.next_gate_value
            THEN (s.next_gate_value - l.latest_view)::numeric
          END AS gate_dist,
          -- Gate crossing: did this sample cross the next gate?
          CASE
            WHEN s.next_gate_value IS NOT NULL
             AND l.latest_view >= s.next_gate_value
            THEN s.next_gate_value
          END AS crossed_gate,
          -- Each stored sample with a gain moves the interval towards the one
          -- its growth rate asks for, by at most a factor of two, and never
          -- beyond twice the interval of the daily gain (the maximum interval
          -- when there is none).  A row that is not being sampled (0 or -2)
          -- needs a gain over targetDeltaUpper and has no interval to stay
          -- near, so only the daily limit applies to it.
          CASE
            WHEN s.priority = -1 THEN -1
            WHEN extract(epoch from l."time" - p.previous_time) > 0
             AND l.latest_view - p.previous_view > CASE
                   WHEN s.priority > 0 THEN 0
                   ELSE ${config.minute.targetDeltaUpper}
                 END
            THEN least(
              greatest(
                -- At least 1 view a day: a rate rounded to 0 would give 0.
                fn_video_collection_priority(greatest(
                  ((l.latest_view - p.previous_view)::numeric
                   / extract(epoch from l."time" - p.previous_time) * 86400)::bigint,
                  1
                )),
                (s.priority + 1) / 2
              ),
              -- NULL for a row without an interval; least() ignores it.
              CASE WHEN s.priority > 0 THEN s.priority * 2 END,
              2 * COALESCE(
                NULLIF(fn_video_collection_priority(s.latest_daily_delta), 0),
                ${config.minute.maxPositivePriority}
              )
            )
            ELSE s.priority
          END AS next_priority,
          fn_video_collection_next_gate_value(l.latest_view) AS new_next_gate
        FROM video_collection_state s
        JOIN latest_rows l ON l.aid = s.aid
        LEFT JOIN LATERAL (
          SELECT vm."view"::bigint AS previous_view,
                 vm."time"         AS previous_time
          FROM video_minute vm
          WHERE vm.aid = l.aid
            AND vm."time" < l."time"
          ORDER BY vm."time" DESC
          LIMIT 1
        ) p ON true
        WHERE s.last_minute_success_at IS NULL
          OR l."time" > s.last_minute_success_at
      ),
      gate_crossings_recorded AS (
        INSERT INTO video_collection_gate_crossings (
          aid, gate_value, previous_view, current_view, crossed_at
        )
        SELECT c.aid, c.crossed_gate, c.previous_view, c.latest_view, c."time"
        FROM computed c
        WHERE c.crossed_gate IS NOT NULL
        ORDER BY c.aid
        ON CONFLICT (aid, gate_value) DO NOTHING
        RETURNING aid, gate_value
      )
      UPDATE video_collection_state s
      SET last_minute_success_at = c."time",
          last_view = c.latest_view,
          last_view_change_at = CASE
            WHEN c.latest_view IS DISTINCT FROM s.last_view THEN c."time"
            ELSE s.last_view_change_at
          END,
          priority = c.next_priority,
          next_minute_due_at = CASE
            WHEN c.next_priority <= 0 THEN NULL

            -- Near gate + observed growth → progressive acceleration
            -- interval = est_seconds_to_gate / 3, clamped to [5s, priority interval].
            -- At interval 1 the upper limit is the next grid slot instead, so
            -- those videos fall due together unless the gate comes first.
            WHEN c.gate_dist IS NOT NULL
             AND c.delta > 0
             AND c.sample_secs > 0
            THEN c."time" + least(
                greatest(c.gate_dist / c.delta * c.sample_secs / 3, 5),
                CASE WHEN c.next_priority = 1
                  THEN extract(epoch from
                    fn_video_collection_next_due_at(s.aid, 1, c."time" + interval '1 second')
                      - c."time")
                  ELSE fn_video_collection_interval_secs(c.next_priority)
                END
              ) * interval '1 second'

            -- Normal schedule: find the next grid-aligned slot strictly after
            -- the sample time.  This avoids two problems at once:
            --   • batch-accumulation delay does not cascade (grid is fixed)
            --   • handler outage does not cause catch-up storms (skips ahead)
            ELSE fn_video_collection_next_due_at(s.aid, c.next_priority, c."time" + interval '1 second')
          END,
          next_gate_value = c.new_next_gate,
          subtitle_state = fn_next_subtitle_state(
            s.subtitle_state,
            c.latest_view,
            c.crossed_gate
          ),
          updated_at = now()
      FROM computed c
      WHERE s.aid = c.aid
        AND (s.last_minute_success_at IS NULL
          OR c."time" > s.last_minute_success_at);

      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
  `);

  await pool.query(`
    DROP TRIGGER IF EXISTS trg_video_minute_collection_state ON video_minute
  `);
  await pool.query(`
    CREATE TRIGGER trg_video_minute_collection_state
    AFTER INSERT ON video_minute
    REFERENCING NEW TABLE AS new_video_minute_rows
    FOR EACH STATEMENT EXECUTE FUNCTION fn_apply_video_minute_collection_update()
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION fn_apply_video_daily_collection_update()
    RETURNS trigger AS $$
    DECLARE
      affected_aids bigint[];
      refresh_now timestamptz := now();
      business_today date := (
        refresh_now AT TIME ZONE '${sqlText(config.minute.collectionBusinessTimezone)}'
      )::date;
    BEGIN
      SELECT array_agg(DISTINCT aid ORDER BY aid) INTO affected_aids
      FROM new_video_daily_rows
      WHERE record_date IN (
        business_today,
        business_today - 1,
        business_today - 7
      );
      IF affected_aids IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM fn_refresh_video_collection_state_from_daily(
        affected_aids,
        refresh_now
      );
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql
    -- The nightly pg_cron sync inserts into video_daily with the default
    -- search_path, so pin the schema the helper functions live in.
    SET search_path FROM CURRENT
  `);

  await pool.query(`
    DROP TRIGGER IF EXISTS trg_video_daily_collection_state ON video_daily
  `);
  await pool.query(`
    CREATE TRIGGER trg_video_daily_collection_state
    AFTER INSERT ON video_daily
    REFERENCING NEW TABLE AS new_video_daily_rows
    FOR EACH STATEMENT EXECUTE FUNCTION fn_apply_video_daily_collection_update()
  `);

  await pool.query(`
    DROP TRIGGER IF EXISTS trg_video_daily_collection_state_update ON video_daily
  `);
  await pool.query(`
    CREATE TRIGGER trg_video_daily_collection_state_update
    AFTER UPDATE ON video_daily
    REFERENCING NEW TABLE AS new_video_daily_rows
    FOR EACH STATEMENT EXECUTE FUNCTION fn_apply_video_daily_collection_update()
  `);

  logger.info("video_collection_state: schema ready");
}
