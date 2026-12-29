import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import axios, { AxiosError } from "axios";
import {
  AccountAuthError,
  playerClient,
  webInterfaceClient,
  webInterfaceDirectClient,
} from "../api/client";
import { config } from "../config";
import type { AccountContext } from "../core/account";
import { StateManager } from "../core/state";
import { Database } from "../database";
import type { BiliDynamicCard, VideoData } from "../types";
import type { DynamicData } from "../types/models/database";
import { DetailsService, type RelatedVideoWorkItem } from "./details.service";
import { DynamicTracker } from "./tracker";

test("only a completed mixed scan persists an account's frontier", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-frontier-"));
  const path = join(directory, "state_7.json");
  // Legacy progress covers category 8 only, even when stored as a scalar.
  writeFileSync(
    path,
    JSON.stringify({
      lastDynamicId: "1000",
      lastDynamicIdByType: { 8: "1000" },
    }),
  );
  const stateManager = new StateManager(path);
  let fail = true;
  const client = axios.create({
    adapter: async (request) => {
      if (request.params.offset && fail) throw new Error("page unavailable");
      return {
        data: {
          code: 0,
          data: {
            items: ["DYNAMIC_TYPE_WORD", "DYNAMIC_TYPE_AV"].map(
              (type, index) => ({
                id_str: String(
                  (request.params.offset ? 800 : 900) - index * 50,
                ),
                type,
                modules: {
                  module_author: {
                    mid: 7,
                    name: "author",
                    pub_ts: String(Math.floor(Date.now() / 1000)),
                  },
                },
              }),
            ),
            offset: "next",
            has_more: !request.params.offset,
          },
        },
        status: 200,
        statusText: "OK",
        headers: {},
        config: request,
      };
    },
  });
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager,
    dynamicClient: client,
  } as AccountContext);
  const savedIds: string[] = [];
  Reflect.set(tracker, "detailsService", {
    saveDynamic: async (card: BiliDynamicCard) => {
      savedIds.push(card.desc.dynamic_id_str);
    },
    processVideo: async () => ({ video: null, relatedVideos: [] }),
  });
  const check = () =>
    Reflect.apply(
      Reflect.get(tracker, "checkDynamics"),
      tracker,
      [],
    ) as Promise<void>;
  const originalWait = config.application.apiWaitTime;
  config.application.apiWaitTime = 0;
  try {
    assert.equal(stateManager.lastFeedDynamicId, 0n);
    await assert.rejects(check(), /page unavailable/);
    assert.equal(new StateManager(path).lastFeedDynamicId, 0n);
    assert.deepEqual(savedIds, ["900", "850"]);
    fail = false;
    await check();
    assert.deepEqual(savedIds, ["900", "850", "900", "850", "800", "750"]);
    assert.equal(new StateManager(path).lastFeedDynamicId, 900n);
  } finally {
    config.application.apiWaitTime = originalWait;
    rmSync(directory, { recursive: true, force: true });
  }
});

const retryVideo = {
  aid: 42n,
  bvid: "BV1retry",
  user_id: 7n,
  type_id: 3,
  title: "retried video",
  description: "",
  pic: "",
  tag: "",
  pubdate: 1_700_000_000,
  ctime: 1_700_000_000,
} as VideoData;

function retryTracker(detailsService: object) {
  const directory = mkdtempSync(join(tmpdir(), "hantang-retry-"));
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager: new StateManager(join(directory, "state_7.json")),
  } as AccountContext);
  Reflect.set(tracker, "detailsService", detailsService);
  return { tracker, directory };
}

const retryCandidate = {
  dynamic: {
    desc: { type: 8, bvid: "BV1retry", rid: 42 },
  },
} as unknown as RelatedVideoWorkItem;

test("failed work items exhaust their attempt budget inside the run", async () => {
  let attempts = 0;
  const { tracker, directory } = retryTracker({
    processVideo: async () => {
      attempts++;
      return { video: null, relatedVideos: [], failed: true };
    },
  });

  const originalWait = config.application.apiWaitTime;
  const originalRetries = config.application.apiRetryTimes;
  config.application.apiWaitTime = 50;
  config.application.apiRetryTimes = 3;

  try {
    Reflect.apply(Reflect.get(tracker, "enqueueRetry"), tracker, [
      retryCandidate,
      0,
      false,
      new Set<string>(),
    ]);
    await Reflect.apply(Reflect.get(tracker, "flushRetries"), tracker, []);

    assert.equal(attempts, 3);
    const pending = Reflect.get(tracker, "pendingRetries") as Map<
      string,
      unknown
    >;
    assert.equal(pending.size, 0);
  } finally {
    config.application.apiWaitTime = originalWait;
    config.application.apiRetryTimes = originalRetries;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovered retries keep the traversal's seen candidates", async () => {
  const related = {
    dynamic: {
      desc: { type: 8, bvid: "BV1related", rid: 43 },
    },
  } as unknown as RelatedVideoWorkItem;
  const { tracker, directory } = retryTracker({
    processVideo: async () => ({
      video: retryVideo,
      relatedVideos: [related],
      failed: false,
    }),
  });
  const seen = new Set(["bvid:BV1retry"]);
  const calls: unknown[][] = [];
  Reflect.set(tracker, "processPage", async (...args: unknown[]) => {
    calls.push(args);
    return [];
  });

  const originalWait = config.application.apiWaitTime;
  const originalRetries = config.application.apiRetryTimes;
  config.application.apiWaitTime = 0;
  config.application.apiRetryTimes = 2;

  try {
    Reflect.apply(Reflect.get(tracker, "enqueueRetry"), tracker, [
      retryCandidate,
      0,
      true,
      seen,
    ]);
    await Reflect.apply(Reflect.get(tracker, "flushRetries"), tracker, []);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[1], 1);
    assert.equal(calls[0]?.[2], seen);
    assert.equal(seen.has("bvid:BV1related"), false);
  } finally {
    config.application.apiWaitTime = originalWait;
    config.application.apiRetryTimes = originalRetries;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a traversal that could not reach its videos keeps the frontier and is retried", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-transport-"));
  const path = join(directory, "state_7.json");
  const stateManager = new StateManager(path);
  const client = axios.create({
    adapter: async (request) => ({
      data: {
        code: 0,
        data: {
          items: [
            {
              id_str: "900",
              type: "DYNAMIC_TYPE_AV",
              basic: { rid_str: "4242" },
              modules: {
                module_author: {
                  mid: 7,
                  name: "author",
                  pub_ts: String(Math.floor(Date.now() / 1000)),
                },
              },
            },
          ],
          offset: "next",
          has_more: false,
        },
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config: request,
    }),
  });
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager,
    dynamicClient: client,
  } as AccountContext);
  let reachable = false;
  let calls = 0;
  Reflect.set(tracker, "detailsService", {
    saveDynamic: async () => {},
    processVideo: async () => {
      calls++;
      return reachable
        ? { video: null, relatedVideos: [] }
        : {
            video: null,
            relatedVideos: [],
            failed: true,
            transportFailure: true,
          };
    },
  });
  const check = () =>
    Reflect.apply(
      Reflect.get(tracker, "checkDynamics"),
      tracker,
      [],
    ) as Promise<boolean>;
  const originalWait = config.application.apiWaitTime;
  const originalRetries = config.application.apiRetryTimes;
  config.application.apiWaitTime = 0;
  config.application.apiRetryTimes = 2;
  try {
    assert.equal(await check(), false);
    assert.equal(calls, 3);
    assert.equal(new StateManager(path).lastFeedDynamicId, 0n);

    reachable = true;
    assert.equal(await check(), true);
    assert.equal(new StateManager(path).lastFeedDynamicId, 900n);
  } finally {
    config.application.apiWaitTime = originalWait;
    config.application.apiRetryTimes = originalRetries;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a proxy outage on the real detail path keeps the frontier and never reaches the direct client", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hantang-proxy-down-"));
  const path = join(directory, "state_7.json");
  const stateManager = new StateManager(path);
  const client = axios.create({
    adapter: async (request) => ({
      data: {
        code: 0,
        data: {
          items: [
            {
              id_str: "900",
              type: "DYNAMIC_TYPE_AV",
              basic: { rid_str: "4242" },
              modules: {
                module_author: {
                  mid: 7,
                  name: "author",
                  pub_ts: String(Math.floor(Date.now() / 1000)),
                },
              },
            },
          ],
          offset: "next",
          has_more: false,
        },
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config: request,
    }),
  });
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager,
    dynamicClient: client,
  } as AccountContext);
  const calls = { proxy: 0, direct: 0 };
  const detailsService = new DetailsService({
    webInterfaceClient: webInterfaceDirectClient,
  });
  Reflect.set(detailsService, "saveDynamic", async () => {});
  Reflect.set(tracker, "detailsService", detailsService);

  const database = Database.getInstance();
  const originalHasProcessed = database.hasProcessedVideoById;
  const originalProxyAdapter = webInterfaceClient.defaults.adapter;
  const originalDirectAdapter = webInterfaceDirectClient.defaults.adapter;
  const originalProxyUrl = config.bilibili.apiProxyUrl;
  const originalWait = config.application.apiWaitTime;
  const originalRetries = config.application.apiRetryTimes;
  const originalPost = axios.post;
  const originalConsole = { error: console.error, warn: console.warn };
  // A request without a valid ticket asks Bilibili for one; keep that offline.
  axios.post = (async () => ({
    data: {
      code: 0,
      data: {
        ticket: "t",
        created_at: Math.floor(Date.now() / 1000),
        ttl: 259200,
      },
    },
  })) as typeof axios.post;
  database.hasProcessedVideoById = async () => false;
  webInterfaceClient.defaults.adapter = async (request) => {
    calls.proxy++;
    throw new AxiosError("timeout", "ECONNABORTED", request);
  };
  webInterfaceDirectClient.defaults.adapter = async (request) => {
    calls.direct++;
    throw new AxiosError("timeout", "ECONNABORTED", request);
  };
  config.bilibili.apiProxyUrl = "https://proxy.example.test";
  config.application.apiWaitTime = 0;
  config.application.apiRetryTimes = 1;
  console.error = () => {};
  console.warn = () => {};
  try {
    const check = Reflect.apply(
      Reflect.get(tracker, "checkDynamics"),
      tracker,
      [],
    ) as Promise<boolean>;
    assert.equal(await check, false);
    assert.ok(calls.proxy > 0);
    assert.equal(calls.direct, 0);
    assert.equal(new StateManager(path).lastFeedDynamicId, 0n);
  } finally {
    console.error = originalConsole.error;
    console.warn = originalConsole.warn;
    axios.post = originalPost;
    database.hasProcessedVideoById = originalHasProcessed;
    webInterfaceClient.defaults.adapter = originalProxyAdapter;
    webInterfaceDirectClient.defaults.adapter = originalDirectAdapter;
    config.bilibili.apiProxyUrl = originalProxyUrl;
    config.application.apiWaitTime = originalWait;
    config.application.apiRetryTimes = originalRetries;
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A feed check with the real details service over one video post, whose video
 * bilibili reports as deleted. `fail.post` and `fail.video` are the errors the
 * database answers with when saving the post and when storing the video.
 */
function databaseCheck(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "hantang-database-"));
  const path = join(directory, "state_7.json");
  const client = axios.create({
    adapter: async (request) => ({
      data: {
        code: 0,
        data: {
          items: [
            {
              id_str: "900",
              type: "DYNAMIC_TYPE_AV",
              basic: { rid_str: "4242" },
              modules: {
                module_author: {
                  mid: 7,
                  name: "author",
                  pub_ts: String(Math.floor(Date.now() / 1000)),
                },
                module_dynamic: { major: { archive: { bvid: "BV1gone" } } },
              },
            },
          ],
          offset: "next",
          has_more: false,
        },
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config: request,
    }),
  });
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager: new StateManager(path),
    dynamicClient: client,
  } as AccountContext);
  const detailsService = new DetailsService();
  Reflect.set(detailsService, "fetchVideoDetails", async () => {
    throw new Error("VIDEO_DELETED:BV1gone");
  });
  Reflect.set(tracker, "detailsService", detailsService);

  const fail: { post?: Error; video?: Error } = {};
  const posts: bigint[] = [];
  const videos: unknown[] = [];
  const database = Database.getInstance();
  t.mock.method(playerClient, "get", async () => ({ data: { code: -404 } }));
  t.mock.method(database, "saveDynamic", async (data: DynamicData) => {
    if (fail.post) throw fail.post;
    posts.push(data.dynamicId);
  });
  t.mock.method(database, "getProcessedVideoIds", async () => new Set());
  t.mock.method(database, "hasProcessedVideoById", async () => false);
  t.mock.method(database, "markVideoDeleted", async (identity: unknown) => {
    if (fail.video) throw fail.video;
    videos.push(identity);
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const restore = withTrackerConfig({ apiRetryTimes: 2, apiWaitTime: 0 });
  t.after(() => {
    restore();
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    fail,
    posts,
    videos,
    check: () =>
      Reflect.apply(
        Reflect.get(tracker, "checkDynamics"),
        tracker,
        [],
      ) as Promise<boolean>,
    savedFrontier: () => new StateManager(path).lastFeedDynamicId,
  };
}

const databaseError = (code: string) =>
  Object.assign(new Error("query failed"), { code });

test("a video the database failed to store keeps the frontier and is read again", async (t) => {
  const feed = databaseCheck(t);
  feed.fail.video = databaseError("57P03");
  assert.equal(await feed.check(), false);
  assert.equal(feed.savedFrontier(), 0n);
  assert.deepEqual(feed.videos, []);

  delete feed.fail.video;
  assert.equal(await feed.check(), true);
  assert.equal(feed.savedFrontier(), 900n);
  assert.deepEqual(feed.videos, [{ type: "bvid", bvid: "BV1gone" }]);
});

test("a post the database failed to save keeps the frontier and is read again", async (t) => {
  const feed = databaseCheck(t);
  feed.fail.post = databaseError("57P03");
  assert.equal(await feed.check(), false);
  assert.equal(feed.savedFrontier(), 0n);
  assert.deepEqual(feed.posts, []);

  delete feed.fail.post;
  assert.equal(await feed.check(), true);
  assert.equal(feed.savedFrontier(), 900n);
  assert.deepEqual(feed.posts, [900n]);
});

test("a video the database rejects as bad data does not hold the frontier", async (t) => {
  const feed = databaseCheck(t);
  feed.fail.video = databaseError("22021");
  assert.equal(await feed.check(), true);
  assert.equal(feed.savedFrontier(), 900n);
});

test("a post the database rejects as bad data does not hold the frontier", async (t) => {
  const feed = databaseCheck(t);
  feed.fail.post = databaseError("22021");
  assert.equal(await feed.check(), true);
  assert.equal(feed.savedFrontier(), 900n);
});

const HOUR = 3600 * 1000;

/**
 * A tracker on a temporary state file whose feed always returns one new video
 * dynamic, with time driven by mocked timers. `processVideo` decides each
 * video's outcome; `videoTimes` records when videos were requested.
 */
function pausingTracker(processVideo: () => Promise<unknown>) {
  const directory = mkdtempSync(join(tmpdir(), "hantang-pause-"));
  const path = join(directory, "state_7.json");
  const stateManager = new StateManager(path);
  stateManager.updateTicket("ticket", Date.now() / 1000 + 30 * 86400);
  stateManager.updateFollowingSync();
  let nextId = 1000;
  const client = axios.create({
    adapter: async (request) => ({
      data: {
        code: 0,
        data: {
          items: [
            {
              id_str: String(nextId++),
              type: "DYNAMIC_TYPE_AV",
              basic: { rid_str: "4242" },
              modules: {
                module_author: {
                  mid: 7,
                  name: "author",
                  pub_ts: String(Math.floor(Date.now() / 1000)),
                },
              },
            },
          ],
          offset: "next",
          has_more: false,
        },
      },
      status: 200,
      statusText: "OK",
      headers: {},
      config: request,
    }),
  });
  const tracker = new DynamicTracker({
    uid: "7",
    stateManager,
    dynamicClient: client,
  } as AccountContext);
  // The daily following sync would reach bilibili; it is not under test here.
  Reflect.set(tracker, "syncFollowingStatus", async () => {});
  const videoTimes: number[] = [];
  Reflect.set(tracker, "detailsService", {
    saveDynamic: async () => {},
    processVideo: async () => {
      videoTimes.push(Date.now());
      return processVideo();
    },
  });
  return {
    tracker,
    videoTimes,
    savedFrontier: () => new StateManager(path).lastFeedDynamicId,
    lastFeedId: () => BigInt(nextId - 1),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

async function settle() {
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function withTrackerConfig(values: Partial<typeof config.application>) {
  const original = { ...config.application };
  Object.assign(config.application, values);
  return () => Object.assign(config.application, original);
}

const riskControl = () => new AccountAuthError(-352, "7", "Risk control");

test("risk control pauses the tracker 4h, then 24h, until a cycle succeeds", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.UTC(2026, 11, 1),
  });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.join(" "));
  });
  const refusedAttempts = new Set([0, 1, 3]);
  let attempt = 0;
  const run = pausingTracker(async () => {
    if (refusedAttempts.has(attempt++)) throw riskControl();
    return { video: null, relatedVideos: [] };
  });
  const restoreConfig = withTrackerConfig({
    fetchInterval: 60_000,
    apiWaitTime: 0,
  });
  try {
    const t0 = Date.now();
    void run.tracker.start();
    await settle();
    assert.deepEqual(run.videoTimes, [t0]);
    assert.equal(Reflect.get(run.tracker, "isRunning"), true);
    assert.match(
      warnings.join("\n"),
      new RegExp(`next retry at ${new Date(t0 + 4 * HOUR).toISOString()}`),
    );

    t.mock.timers.tick(4 * HOUR - 1);
    await settle();
    assert.equal(run.videoTimes.length, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(run.videoTimes, [t0, t0 + 4 * HOUR]);

    t.mock.timers.tick(24 * HOUR - 1);
    await settle();
    assert.equal(run.videoTimes.length, 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(run.videoTimes[2], t0 + 28 * HOUR);
    assert.equal(run.savedFrontier(), run.lastFeedId());

    // The next cycle is refused again: the wait starts over at 4h.
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(run.videoTimes[3], t0 + 28 * HOUR + 60_000);
    t.mock.timers.tick(4 * HOUR);
    await settle();
    assert.equal(run.videoTimes[4], t0 + 32 * HOUR + 60_000);
    assert.equal(Reflect.get(run.tracker, "isRunning"), true);
  } finally {
    run.tracker.stop();
    restoreConfig();
    run.cleanup();
  }
});

test("risk control during the retrospective scan pauses and retries it", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.UTC(2026, 11, 1),
  });
  t.mock.method(console, "warn", () => {});
  let t0 = 0;
  // bilibili refuses every request between 1h and 29h after the start.
  const run = pausingTracker(async () => {
    const elapsed = Date.now() - t0;
    if (elapsed >= HOUR && elapsed < 29 * HOUR) throw riskControl();
    return { video: null, relatedVideos: [] };
  });
  const retrospectiveStarts: number[] = [];
  const retrospective = Reflect.get(run.tracker, "runRetrospective");
  Reflect.set(run.tracker, "runRetrospective", () => {
    retrospectiveStarts.push(Date.now() - t0);
    return Reflect.apply(retrospective, run.tracker, []);
  });
  const restoreConfig = withTrackerConfig({
    fetchInterval: 2 * HOUR,
    retrospectiveInterval: HOUR,
    apiWaitTime: 0,
  });
  try {
    t0 = Date.now();
    void run.tracker.start();
    await settle();
    const firstFrontier = run.savedFrontier();
    assert.equal(firstFrontier, run.lastFeedId());

    t.mock.timers.tick(HOUR);
    await settle();
    assert.deepEqual(retrospectiveStarts, [HOUR]);
    assert.equal(Reflect.get(run.tracker, "isRunning"), true);
    assert.equal(Reflect.get(run.tracker, "pageWatchdog"), null);

    // The feed check due at 2h waits for the pause as well.
    t.mock.timers.tick(4 * HOUR - 1);
    await settle();
    assert.deepEqual(retrospectiveStarts, [HOUR]);
    assert.deepEqual(run.videoTimes, [t0, t0 + HOUR]);

    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(retrospectiveStarts, [HOUR, 5 * HOUR]);
    assert.equal(run.savedFrontier(), firstFrontier);

    t.mock.timers.tick(24 * HOUR - 1);
    await settle();
    assert.deepEqual(retrospectiveStarts, [HOUR, 5 * HOUR]);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(retrospectiveStarts, [HOUR, 5 * HOUR, 29 * HOUR]);
    assert.equal(run.savedFrontier(), run.lastFeedId());
    assert.equal(Reflect.get(run.tracker, "riskControlPauses"), 0);
  } finally {
    run.tracker.stop();
    restoreConfig();
    run.cleanup();
  }
});

test("a logged-out account still stops the tracker and its page watchdog", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: Date.UTC(2026, 11, 1),
  });
  t.mock.method(console, "error", () => {});
  const run = pausingTracker(async () => {
    throw new AccountAuthError(-101, "7", "Account not logged in");
  });
  const restoreConfig = withTrackerConfig({ apiWaitTime: 0 });
  try {
    await run.tracker.start();
    assert.equal(Reflect.get(run.tracker, "isRunning"), false);
    assert.equal(Reflect.get(run.tracker, "pageWatchdog"), null);
    assert.equal(run.savedFrontier(), 0n);
  } finally {
    restoreConfig();
    run.cleanup();
  }
});
