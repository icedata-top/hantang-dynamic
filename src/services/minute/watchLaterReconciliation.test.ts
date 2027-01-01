import assert from "node:assert/strict";
import test from "node:test";
import { CookieJar } from "tough-cookie";
import {
  watchLaterEnabledAccounts,
  watchLaterReconciliationsTotal,
} from "../../metrics/registry";
import { logger } from "../../utils/logger";
import type { WatchLaterAccountContext } from "./watchLaterApi";
import {
  assignDesiredWatchLaterAids,
  runAutomaticWatchLaterManagement,
  type WatchLaterDatabase,
} from "./watchLaterReconciliation";

function item(aid: number, pidV2?: number, tidV2?: number) {
  return {
    aid,
    ...(pidV2 === undefined ? {} : { pid_v2: pidV2 }),
    ...(tidV2 === undefined ? {} : { tidv2: tidV2 }),
    stat: {
      aid,
      coin: 1,
      favorite: 1,
      danmaku: 1,
      view: 1,
      reply: 1,
      share: 1,
      like: 1,
    },
  };
}

function snapshot(
  aids: number[],
  pidV2ByAid: Map<number, number> = new Map(),
  tidV2ByAid: Map<number, number> = new Map(),
) {
  return {
    code: 0,
    data: {
      count: aids.length,
      list: aids.map((aid) =>
        item(aid, pidV2ByAid.get(aid), tidV2ByAid.get(aid)),
      ),
    },
  };
}

function account(
  snapshots: Array<ReturnType<typeof snapshot>>,
  mutationResults: Array<number | Error> = [],
  uid = "7",
  actions: string[] = [],
): WatchLaterAccountContext {
  const cookieJar = new CookieJar();
  cookieJar.setCookieSync("bili_jct=test", "https://www.bilibili.com/");
  return {
    uid,
    cookieJar,
    enableWatchLater: true,
    toViewClient: {
      async get() {
        const response = snapshots.shift();
        if (!response) throw new Error("missing snapshot");
        return { data: response };
      },
      async post(url, body) {
        actions.push(`${url}:${body.get("aid")}`);
        const result = mutationResults.shift() ?? 0;
        if (result instanceof Error) throw result;
        return { data: { code: result } };
      },
    },
  };
}

function database(
  overrides: Partial<WatchLaterDatabase> = {},
): WatchLaterDatabase {
  return {
    async getDesiredWatchLaterSet() {
      return [];
    },
    async syncWatchLaterSnapshot() {
      return 0;
    },
    ...overrides,
  };
}

async function metricValue(
  metric: {
    get(): Promise<{ values: Array<{ labels: object; value: number }> }>;
  },
  labels: object,
): Promise<number | undefined> {
  const { values } = await metric.get();
  return values.find(
    (entry) => JSON.stringify(entry.labels) === JSON.stringify(labels),
  )?.value;
}

test("assigns each desired AID once in deterministic capacity-bounded order", () => {
  for (const accountCount of [1, 2, 3]) {
    const desired = Array.from({ length: accountCount * 980 + 2 }, (_, i) =>
      BigInt(i + 1),
    );
    const assignments = assignDesiredWatchLaterAids(
      desired,
      Array.from({ length: accountCount }, () => new Set<string>()),
      980,
      new Set(),
    );
    assert.equal(assignments.flat().length, accountCount * 980);
    assert.equal(
      new Set(assignments.flat().map(String)).size,
      accountCount * 980,
    );
    assert.deepEqual(assignments[0]?.slice(0, 3), [
      1n,
      BigInt(accountCount + 1),
      BigInt(accountCount * 2 + 1),
    ]);
  }
});

test("syncs healthy snapshots, deletes globally before adding, and shares pacing", async () => {
  const actions: string[] = [];
  const delays: number[] = [];
  const metadata: Array<ReadonlyArray<{ aid: bigint; pidV2: number }>> = [];
  const tidMetadata: Array<ReadonlyArray<{ aid: bigint; tidV2: number }>> = [];
  let target = 0;
  let listed: readonly bigint[] = [];
  const result = await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet(requested, listedAids) {
        target = requested;
        listed = listedAids;
        return [1n, 2n, 3n, 4n];
      },
      async syncWatchLaterSnapshot(
        _accountId,
        _aids,
        pidV2Metadata,
        tidV2Metadata,
      ) {
        metadata.push(pidV2Metadata);
        tidMetadata.push(tidV2Metadata);
        return 0;
      },
    }),
    [
      account(
        [snapshot([90], new Map([[90, 22]]), new Map([[90, 2022]]))],
        [],
        "7",
        actions,
      ),
      account([snapshot([91])], [], "8", actions),
    ],
    2,
    {
      async delay(ms) {
        delays.push(ms);
      },
    },
  );
  assert.equal(target, 4);
  assert.deepEqual(listed, [90n, 91n]);
  assert.deepEqual(metadata, [[{ aid: 90n, pidV2: 22 }], []]);
  assert.deepEqual(tidMetadata, [[{ aid: 90n, tidV2: 2022 }], []]);
  assert.deepEqual(actions, [
    "/del:90",
    "/del:91",
    "/add:1",
    "/add:3",
    "/add:2",
    "/add:4",
  ]);
  assert.deepEqual(delays, [1_000, 1_000, 1_000, 1_000, 1_000]);
  assert.equal(
    result.every((entry) => entry.reason === "completed"),
    true,
  );
});

test("invalid snapshots are unhealthy and publish no routing membership", async () => {
  const healthy: bigint[][] = [];
  let synced = 0;
  await runAutomaticWatchLaterManagement(
    database({
      async syncWatchLaterSnapshot() {
        synced += 1;
        return 0;
      },
    }),
    [account([{ code: 0, data: { count: 1, list: [] } }])],
    undefined,
    {
      onHealthyAccounts(ids) {
        healthy.push([...ids]);
      },
    },
  );
  assert.equal(synced, 0);
  assert.deepEqual(healthy, [[]]);
});

test("a list that fails to read once is read again and keeps its account", async () => {
  const healthy: bigint[][] = [];
  await runAutomaticWatchLaterManagement(
    database(),
    [account([{ code: -500, data: { count: 0, list: [] } }, snapshot([])])],
    undefined,
    {
      onHealthyAccounts(ids) {
        healthy.push([...ids]);
      },
    },
  );
  assert.deepEqual(healthy, [[7n]]);
});

test("a list with a video without counters is synced with that video on it", async () => {
  const synced: bigint[][] = [];
  const list = snapshot([1, 2]);
  const second = list.data.list[1];
  assert.ok(second);
  second.stat.aid = 0;
  await runAutomaticWatchLaterManagement(
    database({
      async syncWatchLaterSnapshot(_accountId, aids) {
        synced.push(aids);
        return 0;
      },
    }),
    [account([list])],
  );
  assert.deepEqual(synced, [[1n, 2n]]);
});

test("sync failure excludes only that account from published routing health", async () => {
  const healthy: bigint[][] = [];
  await runAutomaticWatchLaterManagement(
    database({
      async syncWatchLaterSnapshot(accountId) {
        if (accountId === 7n) throw new Error("database sync failed");
        return 0;
      },
    }),
    [account([snapshot([])], [], "7"), account([snapshot([])], [], "8")],
    undefined,
    {
      onHealthyAccounts(ids) {
        healthy.push([...ids]);
      },
    },
  );
  assert.deepEqual(healthy, [[8n]]);
});

test("deadline reached while paced prevents the next POST and leaves only snapshot state", async () => {
  const actions: string[] = [];
  let now = 0;
  const result = await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n];
      },
    }),
    [account([snapshot([2])], [], "7", actions)],
    undefined,
    {
      now: () => now,
      async delay() {
        now = 14 * 60_000;
      },
    },
  );
  assert.deepEqual(actions, ["/del:2"]);
  assert.equal(result[result.length - 1]?.reason, "deadline");
});

test("an invalid snapshot that consumes the deadline reports deadline", async () => {
  let now = 0;
  let synced = 0;
  let selected = 0;
  const context = account([], [], "7");
  context.toViewClient.get = async () => {
    now = 14 * 60_000;
    return { data: { code: 0 } };
  };

  watchLaterReconciliationsTotal.reset();
  const result = await runAutomaticWatchLaterManagement(
    database({
      async syncWatchLaterSnapshot() {
        synced += 1;
        return 0;
      },
      async getDesiredWatchLaterSet() {
        selected += 1;
        return [];
      },
    }),
    [context],
    undefined,
    { now: () => now },
  );

  assert.deepEqual(result, []);
  assert.equal(synced, 0);
  assert.equal(selected, 0);
  assert.equal(
    await metricValue(watchLaterReconciliationsTotal, { outcome: "deadline" }),
    1,
  );
  watchLaterReconciliationsTotal.reset();
});

test("a stop during an invalid snapshot scan reports stopped", async () => {
  let running = true;
  const context = account([], [], "7");
  context.toViewClient.get = async () => {
    running = false;
    return { data: { code: 0 } };
  };

  watchLaterReconciliationsTotal.reset();
  const result = await runAutomaticWatchLaterManagement(
    database(),
    [context],
    undefined,
    { shouldContinue: () => running },
  );

  assert.deepEqual(result, []);
  assert.equal(
    await metricValue(watchLaterReconciliationsTotal, { outcome: "stopped" }),
    1,
  );
  watchLaterReconciliationsTotal.reset();
});

test("capacity, ambiguous response, and cancellation do not replay mutations", async () => {
  const cases: Array<{
    name: string;
    codes?: number[];
    stopDuringDelay?: boolean;
    reason: string;
  }> = [
    { name: "capacity", codes: [90001], reason: "capacity_blocked" },
    { name: "ambiguous", codes: [90002], reason: "ambiguous" },
    { name: "stopped", stopDuringDelay: true, reason: "stopped" },
  ];
  for (const scenario of cases) {
    const actions: string[] = [];
    let running = true;
    const result = await runAutomaticWatchLaterManagement(
      database({
        async getDesiredWatchLaterSet() {
          return [1n, 2n];
        },
      }),
      [account([snapshot([])], scenario.codes, "7", actions)],
      undefined,
      {
        shouldContinue: () => running,
        async delay() {
          if (scenario.stopDuringDelay) running = false;
        },
      },
    );
    assert.equal(
      result[result.length - 1]?.reason,
      scenario.reason,
      scenario.name,
    );
    assert.equal(actions.length, 1, scenario.name);
  }
});

test("add failures do not prevent later healthy accounts from reconciling", async () => {
  const actions: string[] = [];
  const result = await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n, 2n, 3n];
      },
    }),
    [
      account([snapshot([])], [90001], "7", actions),
      account([snapshot([])], [new Error("network failure")], "8", actions),
      account([snapshot([])], [], "9", actions),
    ],
    undefined,
    { async delay() {} },
  );

  assert.deepEqual(actions, ["/add:1", "/add:2", "/add:3"]);
  assert.deepEqual(
    result.map((entry) => entry.reason),
    [
      "completed",
      "completed",
      "completed",
      "capacity_blocked",
      "ambiguous",
      "completed",
    ],
  );
});

test("a refused change stops only that account's changes for the cycle", async (t) => {
  const warn = t.mock.method(logger, "warn", () => {});
  const actions: string[] = [];
  const healthy: bigint[][] = [];
  const readLimited: bigint[] = [];
  const refused = new Set<bigint>();
  const result = await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n, 2n, 3n, 4n];
      },
    }),
    [
      account([snapshot([90, 91])], [0, 0, -702], "7", actions),
      account([snapshot([92])], [], "8", actions),
    ],
    undefined,
    {
      async delay() {},
      onHealthyAccounts: (ids) => healthy.push([...ids]),
      onAccountRateLimited: (accountId) => readLimited.push(accountId),
      refusedChangeAccountIds: refused,
    },
  );

  assert.deepEqual(actions, [
    "/del:90",
    "/del:91",
    "/del:92",
    "/add:1",
    "/add:2",
    "/add:4",
  ]);
  assert.deepEqual(
    result.map(({ reason }) => reason),
    ["completed", "completed", "rate_limited", "completed"],
  );
  assert.deepEqual([...refused], [7n]);
  assert.deepEqual(readLimited, []);
  assert.deepEqual(healthy, [[7n, 8n]]);
  assert.match(
    String(warn.mock.calls[0]?.arguments[0]),
    /account 7: add of av1 refused \(code -702\)/,
  );
});

test("a used-up delete quota stops that account's deletes until 00:00 or 12:00 UTC", async (t) => {
  const warn = t.mock.method(logger, "warn", () => {});
  const actions: string[] = [];
  const deleteBlockedUntil = new Map<bigint, number>();
  const accounts = [
    account(
      [
        snapshot([90, 91, 92]),
        snapshot([90, 91, 92, 1]),
        snapshot([90, 91, 92, 1]),
      ],
      [-702],
      "7",
      actions,
    ),
    account(
      [snapshot([93]), snapshot([2, 4]), snapshot([2, 4, 3, 5])],
      [],
      "8",
      actions,
    ),
  ];
  let time = Date.parse("2026-12-30T10:00:00.000Z");
  const cycle = async () => {
    actions.length = 0;
    const result = await runAutomaticWatchLaterManagement(
      database({
        async getDesiredWatchLaterSet() {
          return [1n, 2n, 3n, 4n, 5n];
        },
      }),
      accounts,
      4,
      { now: () => time, async delay() {}, deleteBlockedUntil },
    );
    return result.map(({ reason }) => reason);
  };

  // The other account goes on, and account 7 adds into its one free place.
  assert.deepEqual(await cycle(), [
    "delete_quota_used",
    "completed",
    "completed",
    "completed",
  ]);
  assert.deepEqual(actions, [
    "/del:90",
    "/del:93",
    "/add:1",
    "/add:2",
    "/add:4",
  ]);
  // Account 7 is full of videos it cannot remove, so new ones go to account 8.
  time = Date.parse("2026-12-30T11:59:59.000Z");
  await cycle();
  assert.deepEqual(actions, ["/add:3", "/add:5"]);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(
    String(warn.mock.calls[0]?.arguments[0]),
    "Watch Later account 7: delete of av90 refused (code -702); no more deletes until 2026-12-30T12:00:00.000Z",
  );

  time = Date.parse("2026-12-30T12:00:00.000Z");
  await cycle();
  assert.deepEqual(actions, ["/del:90", "/del:91", "/del:92"]);
});

test("snapshot -702 reports the account and excludes it while rate-limited", async () => {
  let cooled = false;
  let requests = 0;
  const context = account([], [], "7");
  context.toViewClient.get = async () => {
    requests += 1;
    if (requests === 1) return { data: { code: -702 } };
    return { data: snapshot([]) };
  };
  const options = {
    isAccountRateLimited: () => cooled,
    onAccountRateLimited: () => {
      cooled = true;
    },
  };

  await runAutomaticWatchLaterManagement(
    database(),
    [context],
    undefined,
    options,
  );
  await runAutomaticWatchLaterManagement(
    database(),
    [context],
    undefined,
    options,
  );
  cooled = false;
  await runAutomaticWatchLaterManagement(
    database(),
    [context],
    undefined,
    options,
  );

  assert.equal(requests, 2);
});

test("a failed delete leaves the other account's deletes and additions", async () => {
  const actions: string[] = [];
  const result = await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n, 2n];
      },
    }),
    [
      account([snapshot([90])], [new Error("network failure")], "7", actions),
      account([snapshot([91])], [], "8", actions),
    ],
    undefined,
    { async delay() {} },
  );

  assert.deepEqual(actions, ["/del:90", "/del:91", "/add:2"]);
  assert.deepEqual(
    result.map((entry) => entry.reason),
    ["ambiguous", "completed", "completed"],
  );
});

test("publishes account health only after a scan completes", async () => {
  watchLaterEnabledAccounts.reset();
  watchLaterEnabledAccounts.set({ state: "healthy" }, 2);
  watchLaterEnabledAccounts.set({ state: "unhealthy" }, 1);
  let finishScan!: () => void;
  const scanBlocked = new Promise<void>((resolve) => {
    finishScan = resolve;
  });
  const context = account([], [], "7");
  context.toViewClient.get = async () => {
    await scanBlocked;
    return { data: snapshot([]) };
  };

  const running = runAutomaticWatchLaterManagement(database(), [context]);
  await Promise.resolve();
  assert.equal(
    await metricValue(watchLaterEnabledAccounts, { state: "healthy" }),
    2,
  );
  assert.equal(
    await metricValue(watchLaterEnabledAccounts, { state: "unhealthy" }),
    1,
  );

  finishScan();
  await running;
  assert.equal(
    await metricValue(watchLaterEnabledAccounts, { state: "healthy" }),
    1,
  );
  assert.equal(
    await metricValue(watchLaterEnabledAccounts, { state: "unhealthy" }),
    0,
  );
  watchLaterEnabledAccounts.reset();
});

test("counts one final reconciliation outcome per cycle", async () => {
  watchLaterReconciliationsTotal.reset();
  await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n, 2n];
      },
    }),
    [account([snapshot([])], [90001], "7"), account([snapshot([])], [], "8")],
    undefined,
    { async delay() {} },
  );
  await runAutomaticWatchLaterManagement(database(), []);
  await runAutomaticWatchLaterManagement(database(), [
    account([snapshot([])], [], "7"),
  ]);
  let nowCalls = 0;
  await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n];
      },
    }),
    [account([snapshot([])], [], "7")],
    undefined,
    { now: () => (nowCalls++ === 0 ? 0 : 14 * 60_000) },
  );
  await runAutomaticWatchLaterManagement(
    database({
      async getDesiredWatchLaterSet() {
        return [1n];
      },
    }),
    [account([snapshot([])], [], "7")],
    undefined,
    { shouldContinue: () => false },
  );
  await assert.rejects(
    runAutomaticWatchLaterManagement(
      database({
        async getDesiredWatchLaterSet() {
          throw new Error("query failed");
        },
      }),
      [account([snapshot([])], [], "7")],
    ),
    /query failed/,
  );

  const { values } = await watchLaterReconciliationsTotal.get();
  assert.deepEqual(
    Object.fromEntries(
      values.map(({ labels, value }) => [labels.outcome, value]),
    ),
    {
      completed: 1,
      deadline: 1,
      internal_failure: 1,
      no_healthy_accounts: 1,
      partial: 1,
      stopped: 1,
    },
  );
  watchLaterReconciliationsTotal.reset();
});

function aidRange(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => first + index);
}

/** Watch Later lists that keep their entries from one cycle to the next. */
function simulatedAccounts(lists: Array<Set<number>>) {
  let elapsed = 0;
  let changes: string[] = [];
  const unhealthy = new Set<number>();
  const deletedVideos = new Set<number>();
  const deletedVideoAids = new Set<string>();
  const accounts = lists.map((list, index) => {
    const context = account([], [], String(index + 7));
    context.toViewClient.get = async () => ({
      data: unhealthy.has(index)
        ? { code: 0, data: { count: 1, list: [] } }
        : snapshot([...list]),
    });
    context.toViewClient.post = async (url, body) => {
      const aid = Number(body.get("aid"));
      changes.push(`${index}${url}:${aid}`);
      if (url === "/del") list.delete(aid);
      else if (deletedVideos.has(aid)) return { data: { code: 90003 } };
      else if (list.size >= 1_000) return { data: { code: 90001 } };
      else list.add(aid);
      return { data: { code: 0 } };
    };
    return context;
  });
  return {
    unhealthy,
    deletedVideos,
    /** Runs one cycle and returns the list changes it requested. */
    async cycle(pool: number[]): Promise<string[]> {
      changes = [];
      await runAutomaticWatchLaterManagement(
        database({
          async getDesiredWatchLaterSet(targetCount) {
            return pool.slice(0, targetCount).map(BigInt);
          },
        }),
        accounts,
        undefined,
        {
          now: () => elapsed,
          async delay(milliseconds) {
            elapsed += milliseconds;
          },
          deletedVideoAids,
        },
      );
      return changes;
    },
  };
}

function assertHoldsOnce(lists: Array<Set<number>>, pool: number[]): void {
  const listed = lists.flatMap((list) => [...list]);
  assert.deepEqual(
    listed.sort((left, right) => left - right),
    [...pool].sort((left, right) => left - right),
  );
}

test("videos entering and leaving the pool do not move the others between accounts", async () => {
  const pool = aidRange(1, 1_960);
  const lists = [
    new Set(pool.filter((_, index) => index % 2 === 0)),
    new Set(pool.filter((_, index) => index % 2 === 1)),
  ];
  const simulation = simulatedAccounts(lists);
  // Nine enter at the top; nine leave near the end, all from one account.
  const leaving = new Set(aidRange(0, 9).map((index) => 1_901 + index * 2));
  const nextPool = [
    ...aidRange(5_001, 9),
    ...pool.filter((aid) => !leaving.has(aid)),
  ];

  const changes = await simulation.cycle(nextPool);

  assert.equal(changes.length, 18);
  assertHoldsOnce(lists, nextPool);
  assert.deepEqual(await simulation.cycle(nextPool), []);
});

test("uneven lists fill to the full target over several cycles and then stay quiet", async () => {
  // Of the 533 listed videos, 65 are still in the pool.
  const lists = [new Set(aidRange(1, 533)), new Set<number>()];
  const pool = aidRange(469, 1_960);
  const simulation = simulatedAccounts(lists);

  const changesPerCycle: number[] = [];
  for (let cycle = 0; cycle < 4; cycle += 1) {
    changesPerCycle.push((await simulation.cycle(pool)).length);
  }

  // 468 deletions and 1,895 additions, at most one per second for 14 minutes.
  assert.deepEqual(changesPerCycle, [840, 840, 683, 0]);
  assertHoldsOnce(lists, pool);
  assert.deepEqual(
    lists.map((list) => list.size),
    [980, 980],
  );
});

test("an unhealthy account's videos move to the healthy one and are listed once after its return", async () => {
  const pool = aidRange(1, 1_960);
  const lists = [
    new Set(pool.filter((_, index) => index % 2 === 0)),
    new Set(pool.filter((_, index) => index % 2 === 1)),
  ];
  const simulation = simulatedAccounts(lists);

  simulation.unhealthy.add(0);
  for (let cycle = 0; cycle < 3; cycle += 1) await simulation.cycle(pool);
  assertHoldsOnce([lists[1] ?? new Set()], pool.slice(0, 980));
  assert.equal(lists[0]?.size, 980);

  simulation.unhealthy.clear();
  // The 490 videos now on both lists leave one of them, and 490 are added.
  assert.equal((await simulation.cycle(pool)).length, 840);
  assert.equal((await simulation.cycle(pool)).length, 140);
  assertHoldsOnce(lists, pool);
  assert.deepEqual(await simulation.cycle(pool), []);
});

test("pool videos above an account's limit move to an account with free places", async () => {
  const pool = aidRange(1, 1_000);
  const lists = [new Set(pool), new Set<number>()];
  const simulation = simulatedAccounts(lists);

  assert.equal((await simulation.cycle(pool)).length, 40);
  assertHoldsOnce(lists, pool);
  assert.deepEqual(
    lists.map((list) => list.size),
    [980, 20],
  );
  assert.deepEqual(await simulation.cycle(pool), []);
});

test("a deleted video is skipped, named in the log and not tried again while it stays in the pool", async (t) => {
  const warn = t.mock.method(logger, "warn", () => {});
  const lists = [new Set<number>(), new Set<number>()];
  const simulation = simulatedAccounts(lists);
  simulation.deletedVideos.add(1).add(2);
  const pool = aidRange(1, 6);

  watchLaterReconciliationsTotal.reset();
  assert.equal((await simulation.cycle(pool)).length, 6);
  assertHoldsOnce(lists, [3, 4, 5, 6]);
  assert.equal(
    await metricValue(watchLaterReconciliationsTotal, { outcome: "completed" }),
    1,
  );
  watchLaterReconciliationsTotal.reset();
  const messages = warn.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(messages.length, 2);
  assert.match(messages[0] ?? "", /av1\b/);
  assert.match(messages[1] ?? "", /av2\b/);
  assert.deepEqual(await simulation.cycle(pool), []);

  // Public again: tried once more after it has left the pool and come back.
  simulation.deletedVideos.clear();
  assert.deepEqual(await simulation.cycle(aidRange(2, 5)), []);
  assert.equal((await simulation.cycle(pool)).length, 1);
  assertHoldsOnce(lists, [1, 3, 4, 5, 6]);
});
