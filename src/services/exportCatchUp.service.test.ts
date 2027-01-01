import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach, mock } from "node:test";
import { type DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import axios from "axios";
import mysql from "mysql2/promise";
import type { Pool } from "pg";
import { AccountAuthError } from "../api/client";
import { config } from "../config";
import type { AccountContext } from "../core/account";
import { StateManager } from "../core/state";
import { Database } from "../database";
import { getUnexportedVideos } from "../database/videos";
import { runImportCsv } from "../scripts/import-csv";
import type { BiliVideoFullDetailResponse, VideoData } from "../types";
import { DetailsService } from "./details.service";
import {
  exportMissedVideos,
  startExportCatchUp,
} from "./exportCatchUp.service";
import { RecommendationRefreshService } from "./recommendation-refresh.service";
import { DynamicTracker } from "./tracker";

const HOUR = 3600_000;
const originalMysql = { ...config.export.mysql };
const originalWait = config.application.apiWaitTime;

/** The two PostgreSQL tables, in DuckDB so the real query selects the rows. */
let tables: DuckDBConnection;
let mysqlAids: Set<string>;
let mysqlDown: boolean;
/** Videos whose minute sampling the exporter started. */
let sampledAids: string[];
let openConnections: number;
let connectionAttempts: number;

const db = {
  getUnexportedVideos: (options: Parameters<typeof getUnexportedVideos>[1]) =>
    getUnexportedVideos(
      {
        query: async (sql: string, values: string[]) => ({
          rows: (await tables.runAndReadAll(sql, values)).getRowObjectsJson(),
        }),
      } as unknown as Pool,
      options,
    ),
};

beforeEach(async () => {
  tables = await (await DuckDBInstance.create(":memory:")).connect();
  await tables.run(`
    CREATE TABLE processed_videos (
      aid BIGINT PRIMARY KEY, bvid VARCHAR, pubdate BIGINT, title VARCHAR,
      description VARCHAR, tag VARCHAR, pic VARCHAR, type_id INTEGER,
      user_id BIGINT, is_filtered BOOLEAN, is_deleted BOOLEAN,
      created_at TIMESTAMPTZ, tid_v2 INTEGER
    );
    CREATE TABLE video_static (aid BIGINT PRIMARY KEY);
  `);
  mysqlAids = new Set();
  mysqlDown = false;
  sampledAids = [];
  mock.method(
    Database.getInstance(),
    "startVideoCollection",
    async (aids: bigint[]) => {
      sampledAids.push(...aids.map(String));
      return aids.length;
    },
  );
  openConnections = 0;
  connectionAttempts = 0;
  config.application.apiWaitTime = 0;
  Object.assign(config.export.mysql, {
    enabled: true,
    host: "192.0.2.1",
    port: 3306,
    username: "user",
    password: "password",
    database: "database",
    table: "video_static",
  });
  mock.method(mysql, "createConnection", async () => {
    openConnections++;
    connectionAttempts++;
    const close = () => {
      openConnections--;
    };
    return {
      async query({ values }: { values: [unknown[][]] }) {
        if (mysqlDown) throw new Error("server has gone away");
        for (const [aid] of values[0]) mysqlAids.add(String(aid));
      },
      end: async () => close(),
      destroy: close,
    };
  });
});

afterEach(() => {
  mock.restoreAll();
  Object.assign(config.export.mysql, originalMysql);
  config.application.apiWaitTime = originalWait;
  tables.closeSync();
});

async function store(
  aid: number,
  {
    passed = true,
    deleted = false,
    ageMs = 3 * HOUR,
    title = "初音ミク",
    description = "",
    tidV2 = 0,
  } = {},
) {
  await tables.run(
    `INSERT INTO processed_videos
     VALUES ($1, $2, 1, $6, $7, '', '', 3, 7, $3, $4, $5::timestamptz, $8)`,
    [
      aid,
      `BV${aid}`,
      passed,
      deleted,
      new Date(Date.now() - ageMs).toISOString(),
      title,
      description,
      tidV2,
    ],
  );
}

/** Store many videos in one transaction, so with the same `created_at`. */
async function storeMany(aids: { from: number; to: number }, title: string) {
  await tables.run(
    `INSERT INTO processed_videos
     SELECT i, 'BV' || i, 1, $3, '', '', '', 3, 7, true, NULL, $4::timestamptz, NULL
     FROM range($1::bigint, $2::bigint) AS t(i)`,
    [aids.from, aids.to, title, new Date(Date.now() - 24 * HOUR).toISOString()],
  );
}

const video = (aid: number, { title = "初音ミク", description = "" } = {}) =>
  ({
    aid: BigInt(aid),
    bvid: `BV${aid}`,
    user_id: 7n,
    type_id: 3,
    title,
    description,
    pic: "",
    tag: "",
    pubdate: 1,
  }) as VideoData;

/** A tracker whose feed holds the given videos and which stores each one. */
function trackerFor(aids: number[], statePath: string, failingAid?: number) {
  const items = aids.map((aid) => ({
    id_str: String(aid),
    type: "DYNAMIC_TYPE_AV",
    basic: { rid_str: String(aid) },
    modules: {
      module_author: {
        mid: 7,
        name: "author",
        pub_ts: String(Math.floor(Date.now() / 1000)),
      },
    },
  }));
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager: new StateManager(statePath),
    dynamicClient: axios.create({
      adapter: async (request) => ({
        data: { code: 0, data: { items, offset: "", has_more: false } },
        status: 200,
        statusText: "OK",
        headers: {},
        config: request,
      }),
    }),
  } as AccountContext);
  Reflect.set(tracker, "isRunning", true);
  Reflect.set(tracker, "detailsService", {
    saveDynamic: async () => {},
    processVideo: async ({ desc }: { desc: { rid: unknown } }) => {
      const aid = Number(desc.rid);
      if (aid === failingAid)
        throw new AccountAuthError(-101, "7", "logged out");
      await store(aid);
      return { video: video(aid), relatedVideos: [] };
    },
  });
  return tracker;
}

const checkDynamics = (tracker: DynamicTracker): Promise<boolean> =>
  Reflect.apply(Reflect.get(tracker, "checkDynamics"), tracker, []);

async function withStatePath(run: (path: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "hantang-export-"));
  try {
    await run(join(directory, "state_7.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a video admitted by the recommendation refresh is exported", async () => {
  const detail = (aid: number, Related: object[]) =>
    ({
      data: { View: { aid: BigInt(aid), stat: { view: 100 } }, Related },
    }) as unknown as BiliVideoFullDetailResponse;
  const service = new RecommendationRefreshService({
    database: {
      getProcessedVideoAids: async () => new Set(),
      markVideosProcessedWithCollectionState: async (items) => {
        for (const item of items)
          await store(Number(item.video.aid), { passed: item.filtered });
        return items.length;
      },
      refreshProcessedVideosFromRecommendations: async () => 0,
      upsertPidV2Names: async () => 0,
    },
    detailsService: {
      processVideoDetailResponse: async ({ View }) => ({
        videoData: video(Number(View.aid)),
      }),
    },
    fetchDetail: async (id) =>
      detail(Number(id), id === 1 ? [{ aid: 2, pid_v2: 7 }] : []),
    getPidV2Whitelist: async () => new Set([7]),
    rateLimiter: { acquire: async () => () => {} },
  });
  await service.collectForAids([{ aid: 1n }]);
  assert.deepEqual([...mysqlAids], []);

  await exportMissedVideos(db);
  assert.deepEqual([...mysqlAids], ["2"]);
});

/** Videos 1 to 3: about vocal synthesis, uncertain, and unrelated. */
const mixed = [
  video(1, { title: "【洛天依】原创曲" }),
  video(2, { title: "乐队翻唱", description: "原曲：n-buna" }),
  video(3, { title: "乐队翻唱" }),
];

/** A tracker whose feed holds `mixed` videos, optionally failing each once. */
function mixedTrackerFor(aids: number[], statePath: string, failOnce = false) {
  const tracker = trackerFor(aids, statePath);
  const failed = new Set<number>();
  Reflect.set(tracker, "detailsService", {
    saveDynamic: async () => {},
    processVideo: async ({ desc }: { desc: { rid: unknown } }) => {
      const aid = Number(desc.rid);
      if (failOnce && !failed.has(aid)) {
        failed.add(aid);
        return { video: null, relatedVideos: [], failed: true };
      }
      return { video: mixed[aid - 1], relatedVideos: [] };
    },
  });
  return tracker;
}

test("a feed page writes no video unrelated to vocal synthesis", async () => {
  await withStatePath(async (path) => {
    await checkDynamics(mixedTrackerFor([1, 2, 3], path));
    assert.deepEqual([...mysqlAids].sort(), ["1", "2"]);
  });
});

test("a recovered retry writes no video unrelated to vocal synthesis", async () => {
  await withStatePath(async (path) => {
    await checkDynamics(mixedTrackerFor([1, 2, 3], path, true));
    assert.deepEqual([...mysqlAids].sort(), ["1", "2"]);
  });
});

test("a CSV import writes no video unrelated to vocal synthesis", async () => {
  const database = Database.getInstance();
  mock.method(database, "init", async () => {});
  mock.method(database, "close", async () => {});
  mock.method(database, "getAllProcessedIds", async () => new Set<string>());
  mock.method(
    DetailsService.prototype,
    "processVideoById",
    async (bvid: string) => ({
      video: mixed[Number(bvid.slice(2)) - 1],
      relatedVideos: [],
    }),
  );
  const argv = process.argv;
  try {
    await withStatePath(async (path) => {
      writeFileSync(path, "bvid\nBV1\nBV2\nBV3\n");
      process.argv = ["node", "index", "--import", path];
      await runImportCsv();
    });
  } finally {
    process.argv = argv;
  }
  assert.deepEqual([...mysqlAids].sort(), ["1", "2"]);
});

test("a page without any wanted video does not connect to MySQL", async () => {
  await withStatePath(async (path) => {
    assert.equal(await checkDynamics(mixedTrackerFor([3], path)), true);
    assert.equal(new StateManager(path).lastFeedDynamicId, 3n);
    assert.equal(connectionAttempts, 0);
  });
});

test("a failing MySQL does not stop a tracker and its videos are written later", async () => {
  await withStatePath(async (path) => {
    mysqlDown = true;
    assert.equal(await checkDynamics(trackerFor([41], path)), true);
    assert.equal(connectionAttempts, 1);
    assert.equal(new StateManager(path).lastFeedDynamicId, 41n);
    await exportMissedVideos(db);
    assert.equal(openConnections, 0);
    assert.deepEqual([...mysqlAids], []);
    assert.deepEqual(sampledAids, []);

    mysqlDown = false;
    await exportMissedVideos(db);
    assert.deepEqual([...mysqlAids], ["41"]);
    assert.deepEqual(sampledAids, ["41"]);
  });
});

test("the catch-up repeats hourly after a failure and runs again on a restart", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let passes = 0;
  let passEnded = () => {};
  mock.method(
    Database.getInstance(),
    "getUnexportedVideos",
    async (options: Parameters<typeof getUnexportedVideos>[1]) => {
      const videos = await db.getUnexportedVideos(options);
      passes++;
      setImmediate(() => passEnded());
      if (passes === 1) throw new Error("PostgreSQL unavailable");
      return videos;
    },
  );
  const nextPass = () =>
    new Promise<void>((resolve) => {
      passEnded = resolve;
    });
  try {
    await store(1);
    let pass = nextPass();
    const stop = startExportCatchUp();
    await pass;
    assert.deepEqual([...mysqlAids], []);

    pass = nextPass();
    mock.timers.tick(HOUR);
    await pass;
    assert.deepEqual([...mysqlAids], ["1"]);
    stop();

    await store(2);
    mock.timers.tick(HOUR);
    assert.equal(passes, 2);

    pass = nextPass();
    const stopRestarted = startExportCatchUp();
    await pass;
    stopRestarted();
    assert.deepEqual([...mysqlAids], ["1", "2"]);
  } finally {
    mock.timers.reset();
  }
});

test("videos found by the retrospective scan are exported", async () => {
  await withStatePath(async (path) => {
    await trackerFor([51], path).runRetrospective();
    await exportMissedVideos(db);
    assert.deepEqual([...mysqlAids], ["51"]);
  });
});

test("videos stored by a page that was interrupted before its export are exported", async () => {
  await withStatePath(async (path) => {
    const tracker = trackerFor([61, 62], path, 62);
    await assert.rejects(checkDynamics(tracker), AccountAuthError);
    tracker.stop();
    assert.deepEqual([...mysqlAids], []);
    await exportMissedVideos(db);
    assert.deepEqual([...mysqlAids], ["61"]);
  });
});

test("rejected, deleted, already exported, very recent and old videos are not exported", async () => {
  await store(1);
  await store(2, { passed: false });
  await store(3, { deleted: true });
  await store(4);
  await tables.run("INSERT INTO video_static VALUES (4)");
  await store(5, { ageMs: HOUR });
  await store(6, { ageMs: 7 * 24 * HOUR + HOUR });
  await store(7, { ageMs: 7 * 24 * HOUR - HOUR });
  await exportMissedVideos(db);
  assert.deepEqual([...mysqlAids], ["7", "1"]);
});

test("videos about vocal synthesis and uncertain ones are exported, others are not", async () => {
  await store(1, { title: "【洛天依】原创曲" });
  await store(2, { title: "乐队翻唱", description: "原曲：n-buna" });
  await store(3, { title: "乐队翻唱" });
  await exportMissedVideos(db);
  assert.deepEqual([...mysqlAids].sort(), ["1", "2"]);
});

test("the zone of a stored video is read from its tid_v2", async () => {
  await store(1, { title: "ACE", tidV2: 2022 });
  await exportMissedVideos(db);
  assert.deepEqual([...mysqlAids], ["1"]);
});

test("one pass writes at most 2,000 videos and the next one continues", async () => {
  await storeMany({ from: 1, to: 2002 }, "初音ミク");
  const position = await exportMissedVideos(db);
  assert.equal(mysqlAids.size, 2000);
  assert.equal(mysqlAids.has("2001"), false);

  await exportMissedVideos(db, position);
  assert.equal(mysqlAids.size, 2001);
});

test("a pass whose write failed is repeated from the same video", async () => {
  await storeMany({ from: 1, to: 4002 }, "初音ミク");
  let position = await exportMissedVideos(db);
  mysqlDown = true;
  position = await exportMissedVideos(db, position);
  mysqlDown = false;
  await exportMissedVideos(db, position);
  assert.equal(mysqlAids.size, 4000);
  assert.equal(mysqlAids.has("4001"), false);
});

test("many rejected videos neither make a pass unbounded nor hold back later ones", async () => {
  await storeMany({ from: 1, to: 50_002 }, "乐队翻唱");
  await store(60_000);
  let examined = 0;
  const counting: typeof db = {
    getUnexportedVideos: async (options) => {
      const videos = await db.getUnexportedVideos(options);
      examined += videos.length;
      return videos;
    },
  };
  const position = await exportMissedVideos(counting);
  assert.equal(examined, 50_000);
  assert.equal(mysqlAids.size, 0);

  await exportMissedVideos(counting, position);
  assert.deepEqual([...mysqlAids], ["60000"]);
});

test("the hourly pass continues after the previous one", async () => {
  await storeMany({ from: 1, to: 2002 }, "初音ミク");
  let queries = 0;
  mock.method(
    Database.getInstance(),
    "getUnexportedVideos",
    (options: Parameters<typeof getUnexportedVideos>[1]) => {
      queries++;
      return db.getUnexportedVideos(options);
    },
  );
  mock.timers.enable({ apis: ["setTimeout"] });
  const stop = startExportCatchUp();
  try {
    while (mysqlAids.size < 2001 && queries < 4) {
      mock.timers.tick(HOUR);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(mysqlAids.size, 2001);
  } finally {
    stop();
    mock.timers.reset();
  }
});
