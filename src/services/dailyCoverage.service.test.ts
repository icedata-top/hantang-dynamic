import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import axios from "axios";
import type { Pool } from "pg";
import { config } from "../config";
import { Database } from "../database";
import { getDailyRefreshCoverage } from "../database/stats";
import { logger } from "../utils/logger";
import { startDailyCoverageCheck } from "./dailyCoverage.service";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const originalTelegram = { ...config.notifications.telegram };
const originalEmail = config.notifications.email.enabled;
const originalHttp = config.notifications.http.enabled;

/** The two PostgreSQL tables, in DuckDB so the real query counts the rows. */
let tables: DuckDBConnection;
let warnings: string[];
let errors: unknown[][];
let checks: number;
let databaseDown: boolean;
let stop: () => void;

beforeEach(async () => {
  tables = await (await DuckDBInstance.create(":memory:")).connect();
  await tables.run(`
    CREATE TABLE video_collection_state (
      aid BIGINT PRIMARY KEY, last_daily_record_date DATE
    );
    CREATE TABLE video_static (aid BIGINT PRIMARY KEY);
  `);
  warnings = [];
  errors = [];
  checks = 0;
  databaseDown = false;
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
      return getDailyRefreshCoverage(
        {
          query: async (sql: string, values: string[]) => ({
            rows: (await tables.runAndReadAll(sql, values)).getRowObjectsJson(),
          }),
        } as unknown as Pool,
        date,
      );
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
  tables.closeSync();
});

/** Videos last refreshed from the row of `date`, known to video_static or not. */
async function store(
  count: number,
  date: string,
  { from = 1, known = true } = {},
) {
  const range = `range(${from}, ${from + count}) t(aid)`;
  await tables.run(
    `INSERT INTO video_collection_state SELECT aid, DATE '${date}' FROM ${range}`,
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

test("a stopped check does not run", async () => {
  stop();
  await advance(2 * DAY);
  assert.equal(checks, 0);
});
