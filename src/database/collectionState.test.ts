import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import {
  advanceFailedMinuteVideos,
  advanceSuppressedMinuteSamples,
  getNextMinuteDueAt,
  selectDueMinuteVideos,
} from "./collectionState";
import {
  initCollectionStateSchema,
  repairInactiveVideoCollectionStates,
} from "./schema/collection_state";
import { initializeSchema } from "./schema/index";

function createSchemaInitializationPool(queries: string[]): Pool {
  const query = async (sql: string) => {
    queries.push(sql);
    if (sql.includes("FROM pg_extension")) {
      return { rows: [{ installed: false }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = { query, release() {} };
  return { query, connect: async () => client } as unknown as Pool;
}

test("failed minute advancement carries attempt and completion times", async () => {
  let query = "";
  let values: unknown[] | undefined;
  const pool = {
    async query(sql: string, parameters?: unknown[]) {
      query = sql;
      values = parameters;
      return { rows: [{ count: 1 }], rowCount: 1 };
    },
  } as Pool;
  const attemptStartedAt = new Date("2026-08-20T00:00:00.000Z");
  const completedAt = new Date("2026-08-20T00:02:00.000Z");

  const count = await advanceFailedMinuteVideos(
    pool,
    [1n],
    attemptStartedAt,
    completedAt,
  );

  assert.equal(count, 1);
  assert.match(
    query,
    /fn_advance_failed_minute_videos\(\$1::bigint\[\], \$2, \$3\)/,
  );
  assert.deepEqual(values, [["1"], attemptStartedAt, completedAt]);
});

test("inactive collection-state repair terminals deleted and filtered rows", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: queries.length === 1 ? 1 : 0 };
    },
  } as Pool;

  const repaired = await repairInactiveVideoCollectionStates(pool);
  const repeatedRepair = await repairInactiveVideoCollectionStates(pool);
  const query = queries[0] ?? "";

  assert.equal(repaired, 1);
  assert.equal(repeatedRepair, 0);
  assert.equal(queries[1], query);
  assert.match(query, /UPDATE video_collection_state AS state/);
  assert.match(query, /FROM processed_videos AS video/);
  assert.match(
    query,
    /video\.is_deleted IS TRUE OR video\.is_filtered IS FALSE/,
  );
  assert.match(query, /SET priority = -1/);
  assert.match(query, /next_minute_due_at = NULL/);
  assert.match(query, /state\.priority IS DISTINCT FROM -1/);
  assert.match(query, /OR state\.next_minute_due_at IS NOT NULL/);
});

test("schema initialization reconciles historical inactive collection state", async () => {
  const queries: string[] = [];
  const pool = createSchemaInitializationPool(queries);

  await initializeSchema(pool, "public");

  const processedVideos = queries.findIndex((sql) =>
    sql.includes("CREATE TABLE IF NOT EXISTS processed_videos"),
  );
  const repair = queries.findIndex((sql) =>
    sql.includes("UPDATE video_collection_state AS state"),
  );
  assert.ok(processedVideos >= 0);
  assert.ok(repair > processedVideos);
});

test("daily refresh terminals deleted and filtered state and excludes it", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const schemaSql = queries.join("\n");
  assert.match(
    schemaSql,
    /WHEN video\.is_deleted IS TRUE OR video\.is_filtered IS FALSE THEN -1/,
  );
  assert.match(
    schemaSql,
    /WHEN video_collection_state\.priority = -1 OR EXCLUDED\.priority = -1 THEN -1/,
  );
  assert.match(
    schemaSql,
    /WHEN video_collection_state\.priority = -1 OR EXCLUDED\.priority = -1 THEN NULL/,
  );
  assert.match(schemaSql, /FROM video_collection_state\s+WHERE priority > 0/);
});

test("daily refresh keeps a sampled row without a gain, after the lock check", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const schemaSql = queries
    .join("\n")
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ");
  const keep =
    "WHEN EXCLUDED.latest_daily_delta IS NULL AND EXCLUDED.weekly_avg_daily_delta IS NULL AND video_collection_state.priority > 0 THEN video_collection_state";
  const locked =
    "WHEN video_collection_state.priority = -1 OR EXCLUDED.priority = -1 THEN";
  assert.ok(schemaSql.includes(`${locked} -1 ${keep}.priority`));
  assert.ok(schemaSql.includes(`${locked} NULL ${keep}.next_minute_due_at`));
});

test("minute sample keeps the interval within a factor of two and the daily limit", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const trigger = queries
    .find((sql) => sql.includes("fn_apply_video_minute_collection_update()"))
    ?.replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ");
  assert.ok(trigger);
  assert.match(trigger, /WHEN s\.priority = -1 THEN -1 /);
  assert.ok(trigger.includes("(s.priority + 1) / 2 ), "));
  assert.ok(
    trigger.includes("CASE WHEN s.priority > 0 THEN s.priority * 2 END, "),
  );
  assert.match(
    trigger,
    /2 \* COALESCE\( NULLIF\(fn_video_collection_priority\(s\.latest_daily_delta\), 0\), \d+ \) \) ELSE s\.priority END AS next_priority/,
  );
});

test("a view gate can only bring an interval-1 video forward from its shared due time", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const trigger = queries.find((sql) =>
    sql.includes("fn_apply_video_minute_collection_update()"),
  );
  assert.ok(trigger);
  assert.match(
    trigger,
    /least\(\s*greatest\(c\.gate_dist \/ c\.delta \* c\.sample_secs \/ 3, 5\),\s*CASE WHEN c\.next_priority = 1\s+THEN extract\(epoch from\s+fn_video_collection_next_due_at\(s\.aid, 1, c\."time" \+ interval '1 second'\)\s*- c\."time"\)\s*ELSE fn_video_collection_interval_secs\(c\.next_priority\)\s*END\s*\) \* interval '1 second'/,
  );
});

test("daily refresh falls back to yesterday's row and stores the date it used", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const refreshSql = (
    queries.find((sql) =>
      sql.includes(
        "CREATE OR REPLACE FUNCTION fn_refresh_video_collection_state_from_daily",
      ),
    ) ?? ""
  ).replace(/\s+/g, " ");
  assert.match(
    refreshSql,
    /WHEN v\.today IS NOT NULL THEN v_today ELSE v_yesterday END AS record_date/,
  );
  assert.match(
    refreshSql,
    /WHEN v\.today IS NOT NULL THEN v\.yesterday ELSE v\.two_days_ago END AS previous_view/,
  );
  assert.match(
    refreshSql,
    /WHEN v\.today IS NOT NULL THEN v\.seven_days_ago ELSE v\.eight_days_ago END AS seven_day_view/,
  );
  assert.match(
    refreshSql,
    /next_due_at\(c\.aid, c\.priority, p_now\) END, c\.record_date, c\.last_view,/,
  );
});

test("daily refresh does not search the batch again for each existing row", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const refreshSql =
    queries.find((sql) =>
      sql.includes(
        "CREATE OR REPLACE FUNCTION fn_refresh_video_collection_state_from_daily",
      ),
    ) ?? "";
  assert.match(
    refreshSql,
    /fn_video_collection_crossed_gate_value\(\s*EXCLUDED\.last_view - EXCLUDED\.latest_daily_delta, EXCLUDED\.last_view\s*\)/,
  );
  assert.doesNotMatch(refreshSql, /c\.aid = EXCLUDED\.aid/);
});

test("suppressed samples advance latest observation without inserting history", async () => {
  let query = "";
  let values: unknown[] | undefined;
  const pool = {
    async query(sql: string, parameters?: unknown[]) {
      query = sql;
      values = parameters;
      return { rows: [{ count: 2 }], rowCount: 1 };
    },
  } as Pool;
  const firstTime = new Date("2026-08-20T00:00:00.000Z");
  const secondTime = new Date("2026-08-20T00:01:00.000Z");

  const count = await advanceSuppressedMinuteSamples(pool, [
    { aid: 1n, time: firstTime, view: 100 },
    { aid: 2n, time: secondTime, view: 200 },
  ]);

  assert.equal(count, 2);
  assert.match(query, /fn_advance_suppressed_minute_samples/);
  assert.doesNotMatch(query, /INSERT INTO video_minute/);
  assert.deepEqual(values, [
    ["1", "2"],
    [firstTime, secondTime],
    [100, 200],
  ]);
});

test("suppressed and persisted samples preserve view-change semantics", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const schemaSql = queries.join("\n");
  assert.match(
    schemaSql,
    /o\.observed_view IS DISTINCT FROM s\.last_view AS view_changed/,
  );
  assert.match(schemaSql, /last_view = d\.observed_view/);
  assert.match(
    schemaSql,
    /WHEN d\.view_changed THEN d\.observed_at\s+ELSE s\.last_view_change_at/,
  );
  assert.match(
    schemaSql,
    /WHEN c\.latest_view IS DISTINCT FROM s\.last_view THEN c\."time"\s+ELSE s\.last_view_change_at/,
  );
});

test("normal suppressed samples use the grid-aligned next due time", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const suppressedSql = queries.find((sql) =>
    sql.includes(
      "CREATE OR REPLACE FUNCTION fn_advance_suppressed_minute_samples",
    ),
  );
  assert.ok(suppressedSql);
  assert.match(
    suppressedSql,
    /fn_video_collection_next_due_at\(\s*s\.aid,\s*s\.priority,\s*o\.observed_at \+ interval '1 second'\s*\) AS normal_due_at/,
  );
  assert.match(suppressedSql, /d\.burst_start < d\.normal_due_at/);
  assert.match(suppressedSql, /ELSE d\.normal_due_at/);
});

test("late and equal observations cannot replace newer collection state", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const schemaSql = queries.join("\n");
  assert.match(schemaSql, /o\.observed_at > s\.last_minute_success_at/);
  assert.match(schemaSql, /l\."time" > s\.last_minute_success_at/);
  assert.match(schemaSql, /d\.observed_at > s\.last_minute_success_at/);
  assert.match(schemaSql, /c\."time" > s\.last_minute_success_at/);
});

test("failed attempts only reschedule state without a newer successful observation", async () => {
  const queries: string[] = [];
  const pool = {
    async query(sql: string) {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
  } as Pool;

  await initCollectionStateSchema(pool);

  const failureAdvanceSql = queries.find((sql) =>
    sql.includes("CREATE OR REPLACE FUNCTION fn_advance_failed_minute_videos"),
  );
  assert.ok(failureAdvanceSql);
  assert.match(
    failureAdvanceSql,
    /last_minute_success_at IS NULL\s+OR s\.last_minute_success_at < p_attempt_started_at/,
  );
  assert.match(failureAdvanceSql, /p_now \+ interval '1 second'/);
  assert.match(failureAdvanceSql, /updated_at = p_now/);
});

test("collection-state schema adds Watch Later state before replacing the due-video function signature", async () => {
  const queries: string[] = [];
  const pool = createSchemaInitializationPool(queries);

  await initializeSchema(pool, "public");

  const collectionStateTable = queries.findIndex((sql) =>
    sql.includes("CREATE TABLE IF NOT EXISTS video_collection_state"),
  );
  const managedAccountColumn = queries.findIndex((sql) =>
    sql.includes("ADD COLUMN IF NOT EXISTS watch_later_managed_account_ids"),
  );
  const dropDueFunction = queries.findIndex((sql) =>
    sql.includes("DROP FUNCTION IF EXISTS fn_select_due_minute_videos"),
  );
  const createDueFunction = queries.findIndex((sql) =>
    sql.includes("CREATE OR REPLACE FUNCTION fn_select_due_minute_videos"),
  );

  assert.ok(collectionStateTable >= 0);
  assert.ok(managedAccountColumn > collectionStateTable);
  assert.ok(dropDueFunction > managedAccountColumn);
  assert.ok(createDueFunction > dropDueFunction);
  assert.equal(
    queries.filter((sql) =>
      sql.includes("DROP FUNCTION IF EXISTS fn_select_due_minute_videos"),
    ).length,
    1,
  );
  assert.equal(
    queries.filter((sql) =>
      sql.includes("CREATE OR REPLACE FUNCTION fn_select_due_minute_videos"),
    ).length,
    1,
  );
  assert.match(
    queries[createDueFunction] ?? "",
    /RETURNS TABLE \(aid bigint, last_view bigint, near_gate boolean, due_at timestamptz, watch_later_managed_account_ids bigint\[\]\)/,
  );
});

test("due minute video decoding preserves the function Watch Later array", async () => {
  const queries: { sql: string; values: unknown[] | undefined }[] = [];
  const now = new Date("2026-08-20T13:45:00.000Z");
  const pool = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      return {
        rows: [
          {
            aid: "722988196",
            last_view: "10880",
            near_gate: false,
            due_at: "2026-08-20T13:45:00.000Z",
            watch_later_managed_account_ids: ["3691008040634728"],
          },
        ],
      };
    },
  } as unknown as Pool;

  const due = await selectDueMinuteVideos(pool, 50, now);

  assert.deepEqual(due, [
    {
      aid: 722988196n,
      lastView: 10880n,
      nearGate: false,
      dueAt: now,
      watchLaterManagedAccountIds: [3691008040634728n],
    },
  ]);
  assert.match(
    queries[0]?.sql ?? "",
    /due\.near_gate OR EXISTS \(\s*SELECT 1 FROM video_collection_state AS state\s+WHERE state\.aid = due\.aid AND state\.priority = 1\s*\) AS near_gate/,
  );
  assert.deepEqual(queries[0]?.values, [now, 50]);
});

test("the next due time is looked up after the caller's timestamp", async () => {
  const queries: { sql: string; values: unknown[] | undefined }[] = [];
  const now = new Date("2026-08-20T13:45:00.000Z");
  const pool = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      return { rows: [{ due: "2026-08-20T13:45:00.001Z" }] };
    },
  } as unknown as Pool;

  const due = await getNextMinuteDueAt(pool, now);

  assert.deepEqual(due, new Date("2026-08-20T13:45:00.001Z"));
  assert.deepEqual(queries, [
    { sql: "SELECT fn_next_minute_due_at($1) AS due", values: [now] },
  ]);
});
