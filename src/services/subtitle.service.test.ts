import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AccountAuthError } from "../api/client";
import { config } from "../config";
import type { AccountContext } from "../core/account";
import { StateManager } from "../core/state";
import { SubtitleService } from "./subtitle.service";

const HOUR = 3600 * 1000;

type Answer = "ok" | "risk" | "logout";

/**
 * A subtitle service over two accounts ("1" first, then "2") and a fake
 * database that always offers the same pending job. `answer` decides how
 * bilibili answers each account's view request; time is driven by mocked
 * timers with one tick per hour.
 */
function harness(
  t: TestContext,
  answer: (uid: string) => Answer,
  /** The job's parts, and what a player request answers. */
  parts = 0,
  player: () => unknown = () => ({ data: { code: 0, data: {} } }),
) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.join(" "));
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "log", () => {});
  // Signing a player request must not fetch keys from bilibili.
  t.mock.method(StateManager.prototype, "isWbiKeysValid", () => true);
  t.mock.getter(StateManager.prototype, "imgKey", () => "a".repeat(32));
  t.mock.getter(StateManager.prototype, "subKey", () => "b".repeat(32));

  const playerRequests: number[] = [];
  const pages = Array.from({ length: parts }, (_, i) => ({
    cid: i + 1,
    page: i + 1,
    part: "",
  }));

  const requests: { uid: string; at: number }[] = [];
  const account = (uid: string) =>
    ({
      uid,
      playerClient: {
        get: async () => {
          playerRequests.push(Date.now());
          return player();
        },
      },
      webInterfaceClient: {
        get: async () => {
          requests.push({ uid, at: Date.now() });
          const result = answer(uid);
          if (result === "risk") {
            throw new AccountAuthError(-352, uid, "Risk control");
          }
          if (result === "logout") {
            throw new AccountAuthError(-101, uid, "Not logged in");
          }
          return {
            data: { code: 0, data: { aid: 42, bvid: "BV1job", pages } },
          };
        },
      },
    }) as unknown as AccountContext;

  const jobsTaken: number[] = [];
  const failures: string[] = [];
  const states: string[] = [];
  const service = new SubtitleService([account("1"), account("2")]);
  Reflect.set(service, "db", {
    selectNextSubtitleJob: async () => {
      jobsTaken.push(Date.now());
      return { aid: 42n, bvid: "BV1job", lastView: 1n, isDeleted: false };
    },
    recordSubtitleFailure: async (_aid: bigint, message: string) => {
      failures.push(message);
      return { state: "pending", failureCount: failures.length };
    },
    upsertSubtitlesBatch: async () => ({
      insertedCount: 0,
      insertedManualCount: 0,
      insertedAiCount: 0,
    }),
    updateSubtitleState: async (_aid: bigint, state: string) => {
      states.push(state);
    },
    cidHasManualSubtitle: async () => false,
    cidHasAiSubtitle: async () => false,
  });

  const originalInterval = config.subtitle.fetchIntervalMs;
  config.subtitle.fetchIntervalMs = HOUR;

  const settle = async () => {
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    service,
    playerRequests,
    states,
    requests,
    jobsTaken,
    failures,
    warnings,
    /** Run the first tick, at time 0. */
    start: async () => {
      service.start();
      await settle();
    },
    /** Advance the clock hour by hour, letting each tick finish. */
    advanceHours: async (hours: number) => {
      for (let i = 0; i < hours; i++) {
        t.mock.timers.tick(HOUR);
        await settle();
      }
    },
    requestsOf: (uid: string) =>
      requests.filter((request) => request.uid === uid).map((r) => r.at),
    stop: async () => {
      await service.stop();
      config.subtitle.fetchIntervalMs = originalInterval;
    },
  };
}

test("risk control pauses an account 4h, then 24h, while the other one takes its jobs", async (t) => {
  // Account 1 is refused until 52h, then works once, then is refused again.
  const run = harness(t, (uid) => {
    if (uid === "2") return "ok";
    return Date.now() === 52 * HOUR ? "ok" : "risk";
  });
  try {
    await run.start();
    assert.deepEqual(run.requests, [
      { uid: "1", at: 0 },
      { uid: "2", at: 0 },
    ]);
    assert.deepEqual(run.failures, []);
    assert.match(
      run.warnings.join("\n"),
      new RegExp(
        `uid=1.*pausing this account for 4h, next retry at ${new Date(4 * HOUR).toISOString()}`,
      ),
    );

    await run.advanceHours(3);
    assert.deepEqual(run.requestsOf("1"), [0]);
    assert.deepEqual(run.requestsOf("2"), [0, HOUR, 2 * HOUR, 3 * HOUR]);

    await run.advanceHours(1);
    assert.deepEqual(run.requestsOf("1"), [0, 4 * HOUR]);
    assert.match(
      run.warnings.join("\n"),
      new RegExp(`for 24h, next retry at ${new Date(28 * HOUR).toISOString()}`),
    );

    await run.advanceHours(48);
    assert.deepEqual(run.requestsOf("1"), [0, 4 * HOUR, 28 * HOUR, 52 * HOUR]);
    // The job at 52h succeeded with account 1, which resets its wait to 4h.
    await run.advanceHours(1);
    assert.equal(run.requestsOf("1")[4], 53 * HOUR);
    assert.match(
      run.warnings[run.warnings.length - 1],
      new RegExp(`for 4h, next retry at ${new Date(57 * HOUR).toISOString()}`),
    );
    // One line per pause: at 0, 4h, 28h and 53h.
    assert.equal(
      run.warnings.filter((line) => line.includes("Risk control")).length,
      4,
    );
    assert.deepEqual(run.failures, []);
  } finally {
    await run.stop();
  }
});

test("with every account paused no job is taken until the earliest retry time", async (t) => {
  // Account 1 is refused at 0h, account 2 from 1h; both work again later.
  const run = harness(t, (uid) => {
    if (uid === "1") return Date.now() === 0 ? "risk" : "ok";
    return Date.now() >= HOUR && Date.now() < 2 * HOUR ? "risk" : "ok";
  });
  try {
    await run.start();
    await run.advanceHours(1);
    assert.deepEqual(run.jobsTaken, [0, HOUR]);
    assert.deepEqual(run.failures, []);

    await run.advanceHours(2);
    assert.deepEqual(run.jobsTaken, [0, HOUR]);
    assert.equal(run.requests.length, 3);

    await run.advanceHours(1);
    assert.deepEqual(run.jobsTaken, [0, HOUR, 4 * HOUR]);
    assert.deepEqual(run.requests[3], { uid: "1", at: 4 * HOUR });
    assert.deepEqual(run.failures, []);
  } finally {
    await run.stop();
  }
});

test("a logged-out account is still disabled for good", async (t) => {
  // Account 1 is logged out; account 2 works until it is logged out at 2h.
  const run = harness(t, (uid) =>
    uid === "1" || Date.now() >= 2 * HOUR ? "logout" : "ok",
  );
  try {
    await run.start();
    await run.advanceHours(1);
    assert.deepEqual(run.requestsOf("1"), [0]);
    assert.deepEqual(run.requestsOf("2"), [0, HOUR]);

    await run.advanceHours(1);
    assert.deepEqual(run.jobsTaken, [0, HOUR, 2 * HOUR]);
    assert.deepEqual(run.failures, []);

    // Neither account is retried and no further job is taken.
    await run.advanceHours(30);
    assert.deepEqual(run.requestsOf("1"), [0]);
    assert.deepEqual(run.requestsOf("2"), [0, HOUR, 2 * HOUR]);
    assert.deepEqual(run.jobsTaken, [0, HOUR, 2 * HOUR]);
    assert.deepEqual(run.failures, []);
  } finally {
    await run.stop();
  }
});

test("the parts of one job are requested apart, and a stop leaves the job pending", async (t) => {
  const run = harness(t, () => "ok", 4);
  const wait = config.application.apiWaitTime;
  config.application.apiWaitTime = 1500;
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await run.start();
  };
  try {
    await run.start();
    assert.deepEqual(run.playerRequests, [0]);
    await tick(1499);
    assert.deepEqual(run.playerRequests, [0]);
    await tick(1);
    await tick(1500);
    assert.deepEqual(run.playerRequests, [0, 1500, 3000]);
    await run.stop();
    assert.deepEqual(run.playerRequests, [0, 1500, 3000]);
    assert.deepEqual(run.states, []);
    assert.deepEqual(run.failures, []);
  } finally {
    config.application.apiWaitTime = wait;
    await run.stop();
  }
});

test("a failed request is recorded with its status and code", async (t) => {
  const run = harness(
    t,
    () => "ok",
    1,
    () =>
      Promise.reject({
        message: "Request failed with status code 500",
        status: 500,
        code: 500,
      }),
  );
  try {
    await run.start();
    assert.deepEqual(run.failures, [
      "Request failed with status code 500 (status 500, code 500)",
    ]);
  } finally {
    await run.stop();
  }
});
