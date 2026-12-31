import assert from "node:assert/strict";
import test from "node:test";
import type { AccountContext } from "../../core/account";
import { minuteSamplesTotal } from "../../metrics/registry";
import type { batchSampleVideoStats } from "./batchSampleVideoStats";
import type { MinuteDatabase } from "./minuteHandler";
import {
  MinuteHandler,
  WATCH_LATER_RATE_LIMIT_COOLDOWN_MS,
} from "./minuteHandler";

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function database(onSelect: () => void): MinuteDatabase {
  return {
    async advanceFailedMinuteVideos() {
      return 0;
    },
    async advanceSuppressedMinuteSamples() {
      return 0;
    },
    async getCollectionWhitelist() {
      return [];
    },
    async getDesiredWatchLaterSet() {
      return [];
    },
    async getComparableMinuteVideos() {
      return new Set();
    },
    async syncWatchLaterSnapshot() {
      return 0;
    },
    async getLatestVideoMinuteSamples() {
      return new Map();
    },
    async getNextMinuteDueAt() {
      return null;
    },
    async insertVideoMinuteSamples() {
      return 0;
    },
    async insertVideoMinuteSamplesWithGateCrossings() {
      return { inserted: 0, gateCrossings: [] };
    },
    async markVideoDeleted() {
      return 0n;
    },
    async getProcessedVideoAids() {
      return new Set();
    },
    async markVideosProcessedWithCollectionState() {
      return 0;
    },
    async refreshProcessedVideosFromRecommendations() {
      return 0;
    },
    async upsertPidV2Names() {
      return 0;
    },
    async selectDueMinuteVideos() {
      onSelect();
      return [];
    },
  };
}

test("minute sampling starts independently while the first watch-later cycle starts immediately", async () => {
  const cycle = deferred();
  let sampled = 0;
  let cycles = 0;
  const handler = new MinuteHandler({
    database: database(() => {
      sampled += 1;
    }),
    loadAccounts: () => [],
    async runWatchLaterManagement() {
      cycles += 1;
      await cycle.promise;
      return [];
    },
  });

  handler.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sampled, 1);
  assert.equal(cycles, 1);

  let stopped = false;
  const stopping = handler.stop().then(() => {
    stopped = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(cycles, 1);
  cycle.resolve();
  await stopping;
  assert.equal(stopped, true);
});

test("watch-later cycles run immediately after an overrun", async () => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  let now = 0;
  let cycles = 0;
  const controller = new AbortController();
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async runWatchLaterManagement() {
      cycles += 1;
      if (cycles === 1) {
        now = 15 * 60_000 + 1;
        return [];
      }
      Reflect.set(handler, "isRunning", false);
      controller.abort();
      return [];
    },
  });
  Date.now = () => now;
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    delays.push(delay ?? 0);
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "runWatchLaterController") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, controller.signal);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(cycles, 2);
  assert.deepEqual(delays, [0]);
});

test("watch-later cycles schedule fifteen minutes from the prior start", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  let cycles = 0;
  const controller = new AbortController();
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async runWatchLaterManagement() {
      cycles += 1;
      if (cycles === 2) {
        Reflect.set(handler, "isRunning", false);
        controller.abort();
      }
      return [];
    },
  });
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    delays.push(delay ?? 0);
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "runWatchLaterController") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, controller.signal);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(cycles, 2);
  assert.equal(delays.length, 1);
  const delay = delays[0];
  const fifteenMinutes = 15 * 60_000;
  assert.ok(delay >= fifteenMinutes * 0.95);
  assert.ok(delay <= fifteenMinutes * 1.05);
});

test("deleted videos and the delete quota are remembered between Watch Later cycles", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const knownAtCycleStart: (string | bigint)[][] = [];
  const controller = new AbortController();
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async runWatchLaterManagement(_database, _accounts, _capacity, options) {
      knownAtCycleStart.push([
        ...(options?.deletedVideoAids ?? []),
        ...(options?.deleteBlockedUntil?.keys() ?? []),
      ]);
      options?.deletedVideoAids?.add("1");
      options?.deleteBlockedUntil?.set(7n, 1);
      if (knownAtCycleStart.length === 2) {
        Reflect.set(handler, "isRunning", false);
        controller.abort();
      }
      return [];
    },
  });
  globalThis.setTimeout = ((callback: () => void) => {
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "runWatchLaterController") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, controller.signal);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.deepEqual(knownAtCycleStart, [[], ["1", 7n]]);
});

test("startup sampling -702 waits for the next scheduled cycle before retry", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const controller = new AbortController();
  const rateLimitedAtCycleStart: boolean[] = [];
  let cycles = 0;
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async sampleVideoStats(_aids, options) {
      options?.onWatchLaterToViewAccountRateLimit?.(7n);
      return [];
    },
    async runWatchLaterManagement(_database, _accounts, _capacity, options) {
      rateLimitedAtCycleStart.push(
        options?.isAccountRateLimited?.(7n) ?? false,
      );
      cycles += 1;
      if (cycles === 2) {
        Reflect.set(handler, "isRunning", false);
        controller.abort();
      }
      return [];
    },
  });
  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [7n] },
  ]);
  globalThis.setTimeout = ((callback: () => void) => {
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "runWatchLaterController") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, controller.signal);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  assert.deepEqual(rateLimitedAtCycleStart, [true, false]);
});

test("the lists of the last scan are read during the next one, and none after it fails", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const controller = new AbortController();
  let duringScan: bigint[] = [];
  let cycles = 0;
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async runWatchLaterManagement(_database, _accounts, _capacity, options) {
      cycles += 1;
      if (cycles === 1) {
        options?.onHealthyAccounts?.(new Set([7n]));
        return [];
      }
      duringScan = [...healthy()];
      Reflect.set(handler, "isRunning", false);
      controller.abort();
      throw new Error("snapshot sync failed");
    },
  });
  const healthy = () =>
    Reflect.get(handler, "healthyWatchLaterAccountIds") as Set<bigint>;
  globalThis.setTimeout = ((callback: () => void) => {
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "runWatchLaterController") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, controller.signal);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.deepEqual(duringScan, [7n]);
  assert.deepEqual([...healthy()], []);
});

test("interval-1 videos leave as one batch every 75 seconds", async () => {
  const slotMs = 75_000;
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const start = Date.parse("2026-12-28T00:00:00.000Z");
  let now = start + 1_000;
  const dueAt = new Map([
    [1n, start + slotMs],
    [2n, start + slotMs],
    [3n, start + slotMs],
    // A slower video that became due shortly before the shared time.
    [4n, start + slotMs - 5_000],
  ]);
  const batches: { secs: number; aids: bigint[] }[] = [];
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async selectDueMinuteVideos() {
        return [...dueAt]
          .filter(([, due]) => due <= now)
          .map(([aid, due]) => ({
            aid,
            lastView: null,
            nearGate: aid !== 4n,
            dueAt: new Date(due),
            needsSeconds: false,
            watchLaterManagedAccountIds: [],
          }));
      },
      async getNextMinuteDueAt() {
        const future = [...dueAt.values()].filter((due) => due > now);
        return future.length > 0 ? new Date(Math.min(...future)) : null;
      },
    },
    loadAccounts: () => [],
    async sampleVideoStats(aids) {
      batches.push({ secs: (now - start) / 1000, aids: [...aids] });
      now += 700;
      for (const aid of aids) {
        dueAt.set(
          aid,
          aid === 4n
            ? now + 3_600_000
            : start + Math.ceil((now + 1_000 - start) / slotMs) * slotMs,
        );
      }
      if (batches.length === 3) Reflect.set(handler, "isRunning", false);
      return [];
    },
  });
  Date.now = () => now;
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    now += delay ?? 0;
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "loop") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, new AbortController().signal);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }

  assert.deepEqual(batches, [
    { secs: 75, aids: [1n, 2n, 3n, 4n] },
    { secs: 150, aids: [1n, 2n, 3n] },
    { secs: 225, aids: [1n, 2n, 3n] },
  ]);
});

for (const slowerVideoWaiting of [false, true]) {
  const state = slowerVideoWaiting ? "a video waiting" : "nothing due";
  test(`a due time between the two queries is not slept through with ${state}`, async () => {
    const originalNow = Date.now;
    const originalSetTimeout = globalThis.setTimeout;
    const slot = Date.parse("2026-12-28T00:01:15.000Z");
    // The timer fired just before the shared time.
    let now = slot - 1;
    const dueAt = new Map([
      [1n, slot],
      [2n, slot + 40_000],
    ]);
    if (slowerVideoWaiting) dueAt.set(3n, slot - 5_000);
    let sampled: { afterSlotMs: number; aids: bigint[] } | undefined;
    const handler = new MinuteHandler({
      database: {
        ...database(() => {}),
        async selectDueMinuteVideos(_limit, at = new Date(now)) {
          const due = [...dueAt]
            .filter(([, time]) => time <= at.getTime())
            .map(([aid, time]) => ({
              aid,
              lastView: null,
              nearGate: aid === 1n,
              dueAt: new Date(time),
              needsSeconds: false,
              watchLaterManagedAccountIds: [],
            }));
          // The query takes long enough for the shared time to pass.
          now += 5;
          return due;
        },
        async getNextMinuteDueAt(at = new Date(now)) {
          const future = [...dueAt.values()].filter((t) => t > at.getTime());
          return new Date(Math.min(...future));
        },
      },
      loadAccounts: () => [],
      async sampleVideoStats(aids) {
        sampled = { afterSlotMs: now - slot, aids: [...aids].sort() };
        Reflect.set(handler, "isRunning", false);
        return [];
      },
    });
    Date.now = () => now;
    globalThis.setTimeout = ((callback: () => void, delay?: number) => {
      now += delay ?? 0;
      queueMicrotask(callback);
      return {} as NodeJS.Timeout;
    }) as typeof setTimeout;
    Reflect.set(handler, "isRunning", true);
    try {
      const run = Reflect.get(handler, "loop") as (
        signal: AbortSignal,
      ) => Promise<void>;
      await run.call(handler, new AbortController().signal);
    } finally {
      Date.now = originalNow;
      globalThis.setTimeout = originalSetTimeout;
    }

    assert.ok(sampled);
    assert.deepEqual(sampled.aids, slowerVideoWaiting ? [1n, 3n] : [1n]);
    assert.ok(sampled.afterSlotMs < 1_000, `${sampled.afterSlotMs} ms late`);
  });
}

test("partial favorite samples persist initially and advance suppressed observations", async () => {
  const insertedAids: bigint[] = [];
  const suppressedSamples: { aid: bigint; time: Date; view: number }[] = [];
  const failedAids: bigint[] = [];
  const sampledAt = new Date("2026-08-18T00:01:00.000Z");
  const db: MinuteDatabase = {
    ...database(() => {}),
    async getLatestVideoMinuteSamples(aids) {
      assert.deepEqual(aids, [1n, 2n, 3n]);
      return new Map([
        [
          2n,
          {
            aid: 2n,
            time: new Date("2026-08-18T00:00:00.000Z"),
            favorite: 1,
            view: 100,
          },
        ],
        [
          3n,
          {
            aid: 3n,
            time: new Date("2026-08-18T00:00:00.000Z"),
            favorite: 1,
            view: 100,
          },
        ],
      ]);
    },
    async insertVideoMinuteSamplesWithGateCrossings(samples) {
      insertedAids.push(...samples.map((sample) => sample.aid));
      return { inserted: samples.length, gateCrossings: [] };
    },
    async advanceSuppressedMinuteSamples(samples) {
      suppressedSamples.push(...samples);
      return samples.length;
    },
    async advanceFailedMinuteVideos(aids) {
      failedAids.push(...aids);
      return aids.length;
    },
  };
  const handler = new MinuteHandler({
    database: db,
    loadAccounts: () => [],
    async sampleVideoStats() {
      return [
        { aid: 1n, time: sampledAt, favorite: 1, view: 100 },
        { aid: 2n, time: sampledAt, favorite: 1, view: 101 },
        { aid: 3n, time: sampledAt, favorite: 1, view: 100 },
      ];
    },
  });

  minuteSamplesTotal.reset();
  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
    { aid: 2n, lastView: 100n, watchLaterManagedAccountIds: [] },
    { aid: 3n, lastView: 100n, watchLaterManagedAccountIds: [] },
  ]);

  assert.deepEqual(insertedAids, [1n]);
  assert.deepEqual(suppressedSamples, [
    { aid: 2n, time: sampledAt, favorite: 1, view: 101 },
    { aid: 3n, time: sampledAt, favorite: 1, view: 100 },
  ]);
  assert.deepEqual(failedAids, []);
  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [
      { labels: { outcome: "persisted" }, value: 1 },
      { labels: { outcome: "suppressed" }, value: 2 },
    ],
  );
  minuteSamplesTotal.reset();
});

for (const insertFails of [false, true]) {
  test(`every listed video is compared with its latest stored sample${insertFails ? ", and losing those rows fails nothing" : ""}`, async () => {
    const inserted: [bigint, number | undefined][] = [];
    const suppressed: bigint[] = [];
    const failed: bigint[] = [];
    const lookups: bigint[][] = [];
    const before = new Date("2026-08-18T00:08:00.000Z");
    const scanAt = new Date("2026-08-18T00:09:00.000Z");
    const readAt = new Date("2026-08-18T00:10:00.000Z");
    const previous = (aid: bigint) => ({ aid, time: before, view: 110 });
    const db: MinuteDatabase = {
      ...database(() => {}),
      async getComparableMinuteVideos(aids) {
        // 4n is marked deleted.
        return new Set(aids.filter((aid) => aid !== 4n));
      },
      async getLatestVideoMinuteSamples(aids) {
        lookups.push(aids);
        // 5n was never stored; 6n was stored after this counter was read.
        return new Map(
          aids
            .filter((aid) => aid !== 5n)
            .map((aid) => [
              aid,
              aid === 6n ? { ...previous(aid), time: readAt } : previous(aid),
            ]),
        );
      },
      async insertVideoMinuteSamplesWithGateCrossings(samples) {
        if (insertFails) throw new Error("write failed");
        inserted.push(
          ...samples.map((s): [bigint, number | undefined] => [
            s.aid,
            s.view ?? undefined,
          ]),
        );
        return { inserted: samples.length, gateCrossings: [] };
      },
      async advanceSuppressedMinuteSamples(samples) {
        suppressed.push(...samples.map((sample) => sample.aid));
        return samples.length;
      },
      async advanceFailedMinuteVideos(aids) {
        failed.push(...aids);
        return aids.length;
      },
    };
    const handler = new MinuteHandler({
      database: db,
      loadAccounts: () => [],
      async sampleVideoStats(aids, options) {
        if (aids.length === 0) return [];
        options?.onUnrequestedWatchLaterSamples?.([
          { aid: 2n, time: readAt, view: 200 },
          { aid: 3n, time: readAt, view: 111 },
          { aid: 4n, time: readAt, view: 900 },
          { aid: 5n, time: readAt, view: 3 },
        ]);
        return [{ aid: 1n, time: readAt, view: 111 }];
      },
    });

    minuteSamplesTotal.reset();
    // The samples of an earlier scan: the newer read of 2n wins, 1n is due.
    await handler.processBatch(
      [{ aid: 1n, lastView: 100n, watchLaterManagedAccountIds: [] }],
      undefined,
      [
        { aid: 1n, time: scanAt, view: 900 },
        { aid: 2n, time: scanAt, view: 500 },
        { aid: 6n, time: scanAt, view: 900 },
      ],
    );

    assert.deepEqual(
      inserted.sort(([a], [b]) => Number(a - b)),
      insertFails
        ? []
        : [
            [2n, 200],
            [5n, 3],
          ],
    );
    assert.deepEqual(suppressed, [1n]);
    assert.deepEqual(failed, []);
    assert.deepEqual(lookups, [[1n], [2n, 6n, 3n, 5n]]);

    if (!insertFails) {
      // The stored rows are now compared with from memory: 2n rose by too
      // little since its 200, 3n's 110 is still the latest, 5n's is now 3.
      lookups.length = 0;
      inserted.length = 0;
      const later = new Date(readAt.getTime() + 75_000);
      await handler.processBatch([], undefined, [
        { aid: 2n, time: later, view: 201 },
        { aid: 3n, time: later, view: 200 },
        { aid: 5n, time: later, view: 60 },
      ]);
      assert.deepEqual(lookups, []);
      assert.deepEqual(inserted, [
        [3n, 200],
        [5n, 60],
      ]);
    }
    minuteSamplesTotal.reset();
  });
}

test("the lists are read together every 75 seconds, and due videos on them wait", async () => {
  const slotMs = 75_000;
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const start =
    Math.ceil(Date.parse("2026-12-28T00:00:00.000Z") / slotMs) * slotMs;
  let now = start - 1_000;
  const videos = [
    // At interval 1 on each list and on none; on a list but near a gate.
    { aid: 1n, lists: [7n], needsSeconds: false },
    { aid: 2n, lists: [8n], needsSeconds: false },
    { aid: 3n, lists: [], needsSeconds: false },
    { aid: 4n, lists: [8n], needsSeconds: true },
  ];
  const dueAt = new Map<bigint, number>(videos.map((v) => [v.aid, start]));
  const calls: { secs: number; lists: string[]; aids: bigint[] }[] = [];
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async selectDueMinuteVideos() {
        return videos
          .filter((v) => (dueAt.get(v.aid) ?? 0) <= now)
          .map((v) => ({
            aid: v.aid,
            lastView: null,
            nearGate: true,
            dueAt: new Date(dueAt.get(v.aid) ?? 0),
            needsSeconds: v.needsSeconds,
            watchLaterManagedAccountIds: v.lists,
          }));
      },
      async getNextMinuteDueAt() {
        const future = [...dueAt.values()].filter((due) => due > now);
        return future.length > 0 ? new Date(Math.min(...future)) : null;
      },
    },
    loadAccounts: () => [watchLaterAccount("8"), watchLaterAccount("7")],
    async sampleVideoStats(aids, options) {
      calls.push({
        secs: (now - start) / 1000,
        lists: (options?.watchLaterLists ?? []).map(({ uid }) => uid).sort(),
        aids: [...aids].sort(),
      });
      for (const aid of aids) {
        dueAt.set(
          aid,
          aid === 4n
            ? now + 40_000
            : start + (Math.floor((now - start) / slotMs) + 1) * slotMs,
        );
      }
      if (calls.length === 6) Reflect.set(handler, "isRunning", false);
      return [];
    },
  });
  const publish = Reflect.get(handler, "setHealthyWatchLaterAccounts") as (
    accountIds: ReadonlySet<bigint>,
  ) => void;
  publish.call(handler, new Set([7n, 8n]));
  // The periods before the first one have been read.
  Reflect.set(handler, "listStep", start / slotMs - 1);
  Date.now = () => now;
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    now += delay ?? 0;
    queueMicrotask(callback);
    return {} as NodeJS.Timeout;
  }) as typeof setTimeout;
  Reflect.set(handler, "isRunning", true);
  try {
    const run = Reflect.get(handler, "loop") as (
      signal: AbortSignal,
    ) => Promise<void>;
    await run.call(handler, new AbortController().signal);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }

  const together = ["7", "8"];
  assert.deepEqual(calls, [
    { secs: 0, lists: together, aids: [1n, 2n, 3n, 4n] },
    // 4n cannot wait for the next read.
    { secs: 40, lists: [], aids: [4n] },
    { secs: 75, lists: together, aids: [1n, 2n, 3n] },
    { secs: 80, lists: [], aids: [4n] },
    { secs: 120, lists: [], aids: [4n] },
    { secs: 150, lists: together, aids: [1n, 2n, 3n] },
  ]);
});

test("new persisted gate crossings queue one recommendation source per video", async () => {
  const collected: bigint[][] = [];
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async insertVideoMinuteSamplesWithGateCrossings(samples) {
        return {
          inserted: samples.length,
          gateCrossings: [
            { aid: 1n, gateValue: 1_000n },
            { aid: 1n, gateValue: 2_000n },
            { aid: 2n, gateValue: 10_000n },
          ],
        };
      },
    },
    loadAccounts: () => [],
    recommendationRefreshService: {
      async collectForAids(sources) {
        collected.push(sources.map((source) => source.aid));
        return {
          errors: 0,
          imported: 0,
          metadataUpdated: 0,
          snapshots: new Map(),
        };
      },
    },
    async sampleVideoStats() {
      return [
        { aid: 1n, time: new Date("2026-08-18T00:01:00.000Z"), view: 1_100 },
        { aid: 2n, time: new Date("2026-08-18T00:01:00.000Z"), view: 10_100 },
      ];
    },
  });

  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
    { aid: 2n, lastView: null, watchLaterManagedAccountIds: [] },
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(collected, [[1n, 2n]]);
});

test("recommendation refresh failure does not fail a persisted minute sample", async () => {
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async insertVideoMinuteSamplesWithGateCrossings(samples) {
        return {
          inserted: samples.length,
          gateCrossings: [{ aid: 1n, gateValue: 1_000n }],
        };
      },
    },
    loadAccounts: () => [],
    recommendationRefreshService: {
      async collectForAids() {
        throw new Error("recommendation request failed");
      },
    },
    async sampleVideoStats() {
      return [{ aid: 1n, time: new Date(), view: 1_001 }];
    },
  });

  minuteSamplesTotal.reset();
  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [{ labels: { outcome: "persisted" }, value: 1 }],
  );
  minuteSamplesTotal.reset();
});

test("minute handler stop waits for queued recommendation refresh", async () => {
  const refresh = deferred();
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    recommendationRefreshService: {
      async collectForAids() {
        await refresh.promise;
        return {
          errors: 0,
          imported: 0,
          metadataUpdated: 0,
          snapshots: new Map(),
        };
      },
    },
  });
  const enqueue = Reflect.get(handler, "enqueueRecommendationRefresh") as (
    sources: Array<{ aid: bigint }>,
  ) => void;
  enqueue.call(handler, [{ aid: 1n }]);
  handler.start();

  let stopped = false;
  const stopping = handler.stop().then(() => {
    stopped = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  refresh.resolve();
  await stopping;
  assert.equal(stopped, true);
});

test("unavailable gate lookup leaves a persisted minute sample successful", async () => {
  let collected = 0;
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async insertVideoMinuteSamplesWithGateCrossings(samples) {
        return {
          inserted: samples.length,
          gateCrossings: [],
          gateCrossingsError: new Error("gate lookup failed"),
        };
      },
    },
    loadAccounts: () => [],
    recommendationRefreshService: {
      async collectForAids() {
        collected += 1;
        return {
          errors: 0,
          imported: 0,
          metadataUpdated: 0,
          snapshots: new Map(),
        };
      },
    },
    async sampleVideoStats() {
      return [{ aid: 1n, time: new Date(), view: 1_001 }];
    },
  });

  minuteSamplesTotal.reset();
  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
  ]);

  assert.equal(collected, 0);
  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [{ labels: { outcome: "persisted" }, value: 1 }],
  );
  minuteSamplesTotal.reset();
});

test("recommendation backlog applies bounded producer backpressure and drains", async () => {
  const first = deferred();
  const batches: bigint[][] = [];
  let calls = 0;
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    recommendationRefreshService: {
      async collectForAids(sources) {
        calls += 1;
        batches.push(sources.map((source) => source.aid));
        if (calls === 1) await first.promise;
        return {
          errors: 0,
          imported: 0,
          metadataUpdated: 0,
          snapshots: new Map(),
        };
      },
    },
  });
  Reflect.set(handler, "isRunning", true);
  const enqueue = Reflect.get(handler, "enqueueRecommendationRefresh") as (
    sources: Array<{ aid: bigint }>,
  ) => Promise<void>;
  let queued = false;
  const pending = enqueue
    .call(
      handler,
      Array.from({ length: 301 }, (_, index) => ({ aid: BigInt(index + 1) })),
    )
    .then(() => {
      queued = true;
    });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(queued, false);
  first.resolve();
  await pending;
  await handler.stop();

  assert.ok(batches.every((batch) => batch.length <= 100));
  assert.deepEqual(
    batches.flat(),
    Array.from({ length: 301 }, (_, index) => BigInt(index + 1)),
  );
});

test("counts persisted samples before a later suppressed-state write fails", async () => {
  const sampledAt = new Date("2026-08-18T00:01:00.000Z");
  const db: MinuteDatabase = {
    ...database(() => {}),
    async getLatestVideoMinuteSamples() {
      return new Map([
        [
          2n,
          {
            aid: 2n,
            time: new Date("2026-08-18T00:00:00.000Z"),
            favorite: 1,
            view: 100,
          },
        ],
      ]);
    },
    async insertVideoMinuteSamplesWithGateCrossings(samples) {
      assert.deepEqual(
        samples.map((sample) => sample.aid),
        [1n],
      );
      return { inserted: samples.length, gateCrossings: [] };
    },
    async advanceSuppressedMinuteSamples() {
      throw new Error("suppressed state write failed");
    },
  };
  const handler = new MinuteHandler({
    database: db,
    loadAccounts: () => [],
    async sampleVideoStats() {
      return [
        { aid: 1n, time: sampledAt, favorite: 1, view: 100 },
        { aid: 2n, time: sampledAt, favorite: 1, view: 100 },
      ];
    },
  });

  minuteSamplesTotal.reset();
  await assert.rejects(
    handler.processBatch([
      { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
      { aid: 2n, lastView: 100n, watchLaterManagedAccountIds: [] },
      { aid: 3n, lastView: null, watchLaterManagedAccountIds: [] },
    ]),
    /suppressed state write failed/,
  );
  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [
      { labels: { outcome: "persisted" }, value: 1 },
      { labels: { outcome: "failed" }, value: 2 },
    ],
  );
  minuteSamplesTotal.reset();
});

test("counts all samples failed when latest-sample lookup fails", async () => {
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async getLatestVideoMinuteSamples() {
        throw new Error("latest sample lookup failed");
      },
    },
    loadAccounts: () => [],
    async sampleVideoStats() {
      return [
        { aid: 1n, time: new Date(), view: 1 },
        { aid: 2n, time: new Date(), view: 2 },
      ];
    },
  });

  minuteSamplesTotal.reset();
  await assert.rejects(
    handler.processBatch([
      { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
      { aid: 2n, lastView: null, watchLaterManagedAccountIds: [] },
    ]),
    /latest sample lookup failed/,
  );
  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [{ labels: { outcome: "failed" }, value: 2 }],
  );
  minuteSamplesTotal.reset();
});

test("counts failed samples when retry-state advancement also fails", async () => {
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async advanceFailedMinuteVideos() {
        throw new Error("retry state write failed");
      },
    },
    loadAccounts: () => [],
    async sampleVideoStats() {
      throw new Error("sampling failed");
    },
  });

  minuteSamplesTotal.reset();
  await assert.rejects(
    handler.processBatch([
      { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
    ]),
    /retry state write failed/,
  );
  assert.deepEqual(
    (await minuteSamplesTotal.get()).values.map(({ labels, value }) => ({
      labels,
      value,
    })),
    [{ labels: { outcome: "failed" }, value: 1 }],
  );
  minuteSamplesTotal.reset();
});

test("failed sampling advances retry state against the attempt start", async () => {
  let attemptStartedAt: Date | undefined;
  const beforeAttempt = new Date();
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async advanceFailedMinuteVideos(_aids, startedAt) {
        attemptStartedAt = startedAt;
        return 1;
      },
    },
    loadAccounts: () => [],
    async sampleVideoStats() {
      throw new Error("sampling failed");
    },
  });

  await handler.processBatch([
    { aid: 1n, lastView: null, watchLaterManagedAccountIds: [] },
  ]);

  assert.ok(attemptStartedAt);
  assert.ok(attemptStartedAt >= beforeAttempt);
  assert.ok(attemptStartedAt <= new Date());
});

test("a failed To View account is removed from subsequent batch routing", async () => {
  const routedAccountIds: bigint[][] = [];
  let calls = 0;
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async sampleVideoStats(_aids, options) {
      routedAccountIds.push([
        ...(Reflect.get(handler, "healthyWatchLaterAccountIds") as Set<bigint>),
      ]);
      calls += 1;
      if (calls === 1) {
        options?.onWatchLaterToViewAccountFailure?.(7n);
      }
      return [];
    },
  });
  const publish = Reflect.get(handler, "setHealthyWatchLaterAccounts") as (
    accountIds: ReadonlySet<bigint>,
  ) => void;
  publish.call(handler, new Set([7n]));
  const due = [{ aid: 1n, lastView: null, watchLaterManagedAccountIds: [7n] }];

  await handler.processBatch(due);
  await handler.processBatch(due);

  assert.deepEqual(routedAccountIds, [[7n], []]);
});

test("repeated -702 retries on the next cycle, then cools the account for 30 minutes", async () => {
  const originalNow = Date.now;
  const routedAccountIds: bigint[][] = [];
  let now = 0;
  let calls = 0;
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async sampleVideoStats(_aids, options) {
      routedAccountIds.push([
        ...(Reflect.get(handler, "healthyWatchLaterAccountIds") as Set<bigint>),
      ]);
      if (calls === 0 || calls === 2) {
        options?.onWatchLaterToViewAccountRateLimit?.(7n);
      }
      calls += 1;
      return [];
    },
  });
  const publish = Reflect.get(handler, "setHealthyWatchLaterAccounts") as (
    accountIds: ReadonlySet<bigint>,
  ) => void;
  const due = [{ aid: 1n, lastView: null, watchLaterManagedAccountIds: [7n] }];
  Date.now = () => now;
  try {
    publish.call(handler, new Set([7n]));
    await handler.processBatch(due);
    publish.call(handler, new Set([7n]));
    await handler.processBatch(due);
    Reflect.set(handler, "watchLaterCycle", 1);
    publish.call(handler, new Set([7n]));
    await handler.processBatch(due);
    Reflect.set(handler, "watchLaterCycle", 2);
    publish.call(handler, new Set([7n]));
    await handler.processBatch(due);
    now = WATCH_LATER_RATE_LIMIT_COOLDOWN_MS;
    Reflect.set(handler, "watchLaterCycle", 3);
    publish.call(handler, new Set([7n]));
    await handler.processBatch(due);
  } finally {
    Date.now = originalNow;
  }

  assert.deepEqual(routedAccountIds, [[7n], [], [7n], [], [7n]]);
});

type SampleOptions = Parameters<typeof batchSampleVideoStats>[1];

function watchLaterAccount(uid: string): AccountContext {
  return { uid, enableWatchLater: true } as unknown as AccountContext;
}

/** Sampler stand-in whose favorite endpoint answered but omitted `aids`. */
function favoriteOmits(
  missing: { aid: bigint; absentFromToViewAccountId: bigint | null }[],
) {
  return async (_aids: bigint[], options?: SampleOptions) => {
    options?.onFavoriteFallbackMissing?.(missing);
    return [];
  };
}

interface MissingVideoHarness {
  handler: MinuteHandler;
  deleted: { identity: unknown; notes: unknown }[];
  advanced: bigint[];
  detailLookups: bigint[];
  additions: { uid: string; aid: bigint; action: string }[];
}

function missingVideoHarness(options: {
  missing: { aid: bigint; absentFromToViewAccountId: bigint | null }[];
  detail: (aid: bigint) => Promise<unknown | null>;
  accounts?: AccountContext[];
  addCode?: number;
  /** The second lookup's answer for a video whose detail lookup gives 404. */
  exists?: boolean;
  noAnswer?: boolean;
}): MissingVideoHarness {
  const deleted: MissingVideoHarness["deleted"] = [];
  const advanced: bigint[] = [];
  const detailLookups: bigint[] = [];
  const additions: MissingVideoHarness["additions"] = [];
  const handler = new MinuteHandler({
    database: {
      ...database(() => {}),
      async markVideoDeleted(identity, notes) {
        deleted.push({ identity, notes });
        return 0n;
      },
      async advanceFailedMinuteVideos(aids) {
        advanced.push(...aids);
        return aids.length;
      },
    },
    loadAccounts: () => options.accounts ?? [],
    sampleVideoStats: favoriteOmits(options.missing),
    async fetchVideoDetail(aid) {
      detailLookups.push(aid);
      return options.detail(aid);
    },
    async videoExists() {
      return options.noAnswer ? undefined : (options.exists ?? false);
    },
    async mutateWatchLater(account, aid, action) {
      additions.push({ uid: account.uid, aid, action });
      return options.addCode ?? 0;
    },
  });
  return { handler, deleted, advanced, detailLookups, additions };
}

function dueVideo(aid: bigint, watchLaterManagedAccountIds: bigint[] = []) {
  return { aid, lastView: null, watchLaterManagedAccountIds };
}

test("a video Bilibili reports deleted is marked deleted instead of resampled", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: null }],
    detail: async () => null,
  });

  await harness.handler.processBatch([dueVideo(5n)]);
  await harness.handler.stop();

  assert.deepEqual(harness.deleted, [
    { identity: { type: "aid", aid: 5n }, notes: undefined },
  ]);
  assert.deepEqual(harness.additions, []);
  assert.deepEqual(harness.advanced, [5n]);
});

test("a video that answers 404 but exists is not marked deleted", async () => {
  const hidden = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: 7n }],
    accounts: [watchLaterAccount("7")],
    detail: async () => null,
    exists: true,
  });
  await hidden.handler.processBatch([dueVideo(5n, [7n])]);
  await hidden.handler.stop();
  assert.deepEqual(hidden.deleted, []);
  assert.deepEqual(hidden.additions, [{ uid: "7", aid: 5n, action: "add" }]);

  const unsure = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: 7n }],
    accounts: [watchLaterAccount("7")],
    detail: async () => null,
    noAnswer: true,
  });
  await unsure.handler.processBatch([dueVideo(5n, [7n])]);
  await unsure.handler.stop();
  assert.deepEqual(unsure.deleted, []);
  assert.deepEqual(unsure.additions, []);
});

test("an unavailable video is marked deleted with its API code", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: 7n }],
    accounts: [watchLaterAccount("7")],
    async detail(aid) {
      throw new Error(`VIDEO_UNAVAILABLE:${aid}:62012:private: only owner`);
    },
  });

  await harness.handler.processBatch([dueVideo(5n, [7n])]);
  await harness.handler.stop();

  assert.deepEqual(harness.deleted, [
    {
      identity: { type: "aid", aid: 5n },
      notes: { api_code: 62012, api_message: "private: only owner" },
    },
  ]);
  assert.deepEqual(harness.additions, []);
});

test("an existing video missing from its Watch Later list is added back", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: 7n }],
    accounts: [watchLaterAccount("3"), watchLaterAccount("7")],
    detail: async () => ({ data: {} }),
  });

  await harness.handler.processBatch([dueVideo(5n, [7n])]);
  await harness.handler.stop();

  assert.deepEqual(harness.additions, [{ uid: "7", aid: 5n, action: "add" }]);
  assert.deepEqual(harness.deleted, []);
});

test("an existing video that was in no Watch Later list is left alone", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: null }],
    accounts: [watchLaterAccount("7")],
    detail: async () => ({ data: {} }),
  });

  await harness.handler.processBatch([dueVideo(5n)]);
  await harness.handler.stop();

  assert.deepEqual(harness.detailLookups, [5n]);
  assert.deepEqual(harness.additions, []);
  assert.deepEqual(harness.deleted, []);
});

test("a failed detail lookup neither deletes nor re-adds the video", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: 7n }],
    accounts: [watchLaterAccount("7")],
    async detail() {
      throw new Error("API Error: Fetch video full detail failed");
    },
  });

  await harness.handler.processBatch([dueVideo(5n, [7n])]);
  await harness.handler.stop();

  assert.deepEqual(harness.deleted, []);
  assert.deepEqual(harness.additions, []);
  assert.deepEqual(harness.advanced, [5n]);
});

test("a video is not re-checked within ten minutes", async () => {
  const harness = missingVideoHarness({
    missing: [{ aid: 5n, absentFromToViewAccountId: null }],
    detail: async () => ({ data: {} }),
  });

  await harness.handler.processBatch([dueVideo(5n)]);
  await harness.handler.stop();
  await harness.handler.processBatch([dueVideo(5n)]);
  await harness.handler.stop();

  assert.deepEqual(harness.detailLookups, [5n]);
});

test("a refused add stops further additions for that account", async () => {
  const harness = missingVideoHarness({
    missing: [
      { aid: 5n, absentFromToViewAccountId: 7n },
      { aid: 6n, absentFromToViewAccountId: 7n },
    ],
    accounts: [watchLaterAccount("7")],
    detail: async () => ({ data: {} }),
    addCode: -702,
  });
  const healthy = Reflect.get(
    harness.handler,
    "healthyWatchLaterAccountIds",
  ) as Set<bigint>;
  healthy.add(7n);

  await harness.handler.processBatch([dueVideo(5n, [7n]), dueVideo(6n, [7n])]);
  await harness.handler.stop();

  assert.deepEqual(harness.additions, [{ uid: "7", aid: 5n, action: "add" }]);
  assert.deepEqual(harness.deleted, []);
  // The list is still read for sampling.
  assert.deepEqual([...healthy], [7n]);
});

test("videos that were sampled successfully are never checked", async () => {
  const detailLookups: bigint[] = [];
  const sampledAt = new Date("2026-08-18T00:01:00.000Z");
  const handler = new MinuteHandler({
    database: database(() => {}),
    loadAccounts: () => [],
    async sampleVideoStats() {
      return [{ aid: 1n, time: sampledAt, favorite: 1, view: 100 }];
    },
    async fetchVideoDetail(aid) {
      detailLookups.push(aid);
      return null;
    },
  });

  await handler.processBatch([dueVideo(1n)]);
  await handler.stop();

  assert.deepEqual(detailLookups, []);
});
