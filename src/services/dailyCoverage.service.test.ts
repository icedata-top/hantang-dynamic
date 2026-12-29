import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import axios from "axios";
import type { Pool } from "pg";
import { config } from "../config";
import { Database } from "../database";
import { getDailyRefreshCoverage } from "../database/stats";
import { getMarkedVideosWithDailyGain } from "../database/videos";
import { logger } from "../utils/logger";
import { startDailyCoverageCheck } from "./dailyCoverage.service";
import { DetailsService } from "./details.service";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const originalTelegram = { ...config.notifications.telegram };
const originalEmail = config.notifications.email.enabled;
const originalHttp = config.notifications.http.enabled;
const originalProxy = config.bilibili.apiProxyUrl;

/** The PostgreSQL tables, in DuckDB so the real query counts the rows. */
let tables: DuckDBConnection;
let warnings: string[];
let errors: unknown[][];
let checks: number;
let refetched: unknown[][];
let databaseDown: boolean;
let stop: () => void;

beforeEach(async () => {
  tables = await (await DuckDBInstance.create(":memory:")).connect();
  await tables.run(`
    CREATE TABLE video_collection_state (
      aid BIGINT PRIMARY KEY, last_daily_record_date DATE,
      latest_daily_delta BIGINT, priority INTEGER
    );
    CREATE TABLE video_static (aid BIGINT PRIMARY KEY);
    CREATE TABLE processed_videos (
      aid BIGINT PRIMARY KEY, bvid VARCHAR, is_deleted BOOLEAN,
      updated_at TIMESTAMPTZ
    );
  `);
  warnings = [];
  errors = [];
  checks = 0;
  refetched = [];
  databaseDown = false;
  config.bilibili.apiProxyUrl = undefined;
  mock.method(
    DetailsService.prototype,
    "processVideoById",
    async (...args: unknown[]) => {
      refetched.push(args);
      return { video: null, relatedVideos: [] };
    },
  );
  mock.method(
    Database.getInstance(),
    "getMarkedVideosWithDailyGain",
    async (date: string, limit: number) =>
      getMarkedVideosWithDailyGain(tablesPool(), date, limit),
  );
  Object.assign(config.notifications.telegram, {
    enabled: true,
    warningEnabled: true,
    botToken: "test-token",
    chatId: "test-chat",
  });
  config.notifications.email.enabled = false;
  config.notifications.http.enabled = false;
  mock.method(axios, "post", async (_url: string, body: { text: string }) => {
    warnings.push(body.text);
  });
  mock.method(logger, "error", (...args: unknown[]) => {
    errors.push(args);
  });
  mock.method(
    Database.getInstance(),
    "getDailyRefreshCoverage",
    async (date: string) => {
      checks++;
      if (databaseDown) throw new Error("PostgreSQL unavailable");
      return getDailyRefreshCoverage(tablesPool(), date);
    },
  );
  // 20:00 in Beijing on the 26th; the next check is on the 27th at 04:00 UTC.
  mock.timers.enable({
    apis: ["setTimeout", "Date"],
    now: Date.parse("2026-12-26T12:00:00Z"),
  });
  stop = startDailyCoverageCheck();
});

afterEach(() => {
  stop();
  mock.timers.reset();
  mock.restoreAll();
  Object.assign(config.notifications.telegram, originalTelegram);
  config.notifications.email.enabled = originalEmail;
  config.notifications.http.enabled = originalHttp;
  config.bilibili.apiProxyUrl = originalProxy;
  tables.closeSync();
});

function tablesPool(): Pool {
  const query = async (sql: string, values: (string | number)[]) => ({
    rows: (await tables.runAndReadAll(sql, values)).getRowObjectsJson(),
  });
  return {
    query,
    // Transaction statements are PostgreSQL's; only the SELECT reaches DuckDB.
    connect: async () => ({
      query: async (sql: string, values: (string | number)[]) =>
        sql.startsWith("SELECT") ? query(sql, values) : { rows: [] },
      release: () => {},
    }),
  } as unknown as Pool;
}

/** Videos last refreshed from the row of `date`, known to video_static or not. */
async function store(
  count: number,
  date: string,
  { from = 1, known = true } = {},
) {
  const range = `range(${from}, ${from + count}) t(aid)`;
  await tables.run(
    `INSERT INTO video_collection_state SELECT aid, DATE '${date}', 0, 1 FROM ${range}`,
  );
  if (known)
    await tables.run(`INSERT INTO video_static SELECT aid FROM ${range}`);
}

/** Advance the clock and let the query and the notification finish. */
async function advance(ms: number) {
  const before = checks;
  mock.timers.tick(ms);
  if (checks === before) return;
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    await tables.run("SELECT 1");
  }
}

test("low coverage is warned about once, with the date, counts and share", async () => {
  await store(60, "2026-12-27");
  await store(30, "2026-12-26", { from: 101 });
  await store(10, "2026-12-20", { from: 201 });
  // Outside the base: refreshed too long ago, or not in video_static.
  await store(50, "2026-12-19", { from: 301 });
  await store(50, "2026-12-27", { from: 401, known: false });

  await advance(16 * HOUR);

  assert.deepEqual(warnings, [
    "Daily refresh for 2026-12-27 covers 60.0% of videos: 60 of the 100 refreshed in the last 7 days",
  ]);
});

test("a refresh covering 97% of the videos is not warned about", async () => {
  await store(97, "2026-12-27");
  await store(3, "2026-12-26", { from: 101 });

  await advance(16 * HOUR);

  assert.equal(checks, 1);
  assert.deepEqual(warnings, []);
});

test("a refresh that reached no video is warned about", async () => {
  await store(5, "2026-12-26");

  await advance(16 * HOUR);

  assert.match(warnings.join(), /covers 0\.0% of videos: 0 of the 5 /);
});

test("having no recently refreshed video at all is warned about", async () => {
  await advance(16 * HOUR);

  assert.match(warnings.join(), /covers 0\.0% of videos: 0 of the 0 /);
});

test("the check runs daily at 04:00 UTC, also after a failed query", async () => {
  databaseDown = true;
  await advance(16 * HOUR - 1);
  assert.equal(checks, 0);
  await advance(1);
  assert.equal(checks, 1);
  assert.match(String(errors[0]?.[0]), /Daily coverage check failed/);

  databaseDown = false;
  await advance(DAY - 1);
  assert.equal(checks, 1);
  await advance(1);
  assert.equal(checks, 2);
  assert.match(warnings.join(), /for 2026-12-28 /);
});

/** A video stored with its mark, last checked `daysAgo`, and its daily gain. */
async function storeMarked(
  aid: number,
  {
    deleted = true,
    gain = 5 as number | null,
    date = "2026-12-27",
    daysAgo = 0,
    priority = -1,
  } = {},
) {
  await tables.run(
    `INSERT INTO processed_videos VALUES (${aid}, 'BV${aid}', ${deleted},
       TIMESTAMPTZ '2026-12-26 00:00:00Z' - INTERVAL ${daysAgo} DAY)`,
  );
  await tables.run(
    `INSERT INTO video_collection_state VALUES (${aid}, DATE '${date}', ${gain}, ${priority})`,
  );
}

test("the daily run refetches the marked videos that show a daily gain", async () => {
  await storeMarked(1);
  await storeMarked(2, { date: "2026-12-26", daysAgo: 1 });
  await storeMarked(3, { gain: 0 });
  await storeMarked(4, { gain: null });
  await storeMarked(5, { date: "2026-12-25" });
  await storeMarked(6, { deleted: false });
  await storeMarked(7, { priority: 0 });

  await advance(16 * HOUR);

  assert.deepEqual(
    refetched.map(([bvid]) => bvid),
    ["BV2", "BV1"],
  );
  assert.deepEqual(refetched[0]?.[1], {
    processRelated: false,
    storeOwner: false,
    skipCacheCheck: true,
  });
});

test("a run takes the marked videos checked longest ago up to its limit", async () => {
  await storeMarked(1);
  await storeMarked(2, { daysAgo: 2 });
  await storeMarked(3, { daysAgo: 1 });

  assert.deepEqual(
    await getMarkedVideosWithDailyGain(tablesPool(), "2026-12-27", 2),
    ["BV2", "BV3"],
  );
});

test("a timed out selection of marked videos is warned about in the log", async () => {
  const logged: unknown[][] = [];
  mock.method(logger, "warn", (...args: unknown[]) => {
    logged.push(args);
  });
  const select = mock.method(
    Database.getInstance(),
    "getMarkedVideosWithDailyGain",
    async () => {
      throw Object.assign(
        new Error("canceling statement due to statement timeout"),
        { code: "57014" },
      );
    },
  );

  await advance(16 * HOUR);
  await advance(DAY);

  assert.equal(select.mock.callCount(), 2);
  assert.equal(
    logged.filter(([message]) => /timed out/.test(String(message))).length,
    2,
  );
  assert.deepEqual(errors, []);
});

test("a stopped check does not run", async () => {
  stop();
  await advance(2 * DAY);
  assert.equal(checks, 0);
});
