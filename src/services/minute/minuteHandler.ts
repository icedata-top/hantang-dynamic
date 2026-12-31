import { fetchVideoFullDetail, videoExists } from "../../api/video";
import { config } from "../../config";
import { loadAccounts } from "../../core/account";
import { Database } from "../../database";
import {
  minuteBatchDurationSeconds,
  minuteBatchesTotal,
  minuteSamplesTotal,
} from "../../metrics/registry";
import type {
  PersistableVideoMinuteSample,
  VideoMinuteSample,
} from "../../types/models/minute";
import { sharedRecommendationApiRateLimiter } from "../../utils/apiRateLimiter";
import { logger } from "../../utils/logger";
import { DetailsService } from "../details.service";
import {
  RecommendationRefreshService,
  type RecommendationSource,
} from "../recommendation-refresh.service";
import {
  batchSampleVideoStats,
  type FavoriteFallbackMissingAid,
} from "./batchSampleVideoStats";
import { isPersistableVideoMinuteSample } from "./completeSample";
import { resolveMissingVideo } from "./missingVideoResolution";
import {
  shouldPersistEarlyMinuteSample,
  shouldPersistMinuteSample,
} from "./persistencePolicy";
import {
  mutateWatchLater,
  WatchLaterMutationPrePostAbortError,
} from "./watchLaterApi";
import { runAutomaticWatchLaterManagement } from "./watchLaterReconciliation";

const MAX_SLEEP_MS = 60_000;
const MIN_SLEEP_MS = 100;
/** Non-gate videos wait at most this long before being flushed. */
const BATCH_TIMEOUT_MS = 30_000;
export const WATCH_LATER_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000;
const RECOMMENDATION_REFRESH_BATCH_SIZE = 100;
const MAX_PENDING_RECOMMENDATION_SOURCES = 200;
/** A video the favorite endpoint omitted is re-checked at most this often. */
const MISSING_VIDEO_RECHECK_MS = 10 * 60_000;
const MAX_PENDING_MISSING_VIDEOS = 200;

export type MinuteDatabase = Pick<
  Database,
  | "advanceFailedMinuteVideos"
  | "advanceSuppressedMinuteSamples"
  | "getDesiredWatchLaterSet"
  | "getEarlyMinuteSampleBaselines"
  | "syncWatchLaterSnapshot"
  | "getLatestVideoMinuteSamples"
  | "getNextMinuteDueAt"
  | "insertVideoMinuteSamples"
  | "insertVideoMinuteSamplesWithGateCrossings"
  | "markVideoDeleted"
  | "getProcessedVideoAids"
  | "markVideosProcessedWithCollectionState"
  | "refreshProcessedVideosFromRecommendations"
  | "selectDueMinuteVideos"
  | "upsertPidV2Names"
>;

export interface MinuteHandlerDependencies {
  database?: MinuteDatabase;
  loadAccounts?: typeof loadAccounts;
  sampleVideoStats?: typeof batchSampleVideoStats;
  runWatchLaterManagement?: typeof runAutomaticWatchLaterManagement;
  recommendationRefreshService?: Pick<
    RecommendationRefreshService,
    "collectForAids"
  >;
  /** Resolves `null` when Bilibili answers 404 for the video. */
  fetchVideoDetail?: (aid: bigint) => Promise<unknown | null>;
  /** Second lookup of a video answered with 404. */
  videoExists?: (aid: bigint) => Promise<boolean | undefined>;
  mutateWatchLater?: typeof mutateWatchLater;
}

function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onDone = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onDone);
      resolve();
    };
    const timer = setTimeout(onDone, ms);
    signal.addEventListener("abort", onDone, { once: true });
    if (signal.aborted) onDone();
  });
}

export class MinuteHandler {
  private db: MinuteDatabase;
  private readonly accounts: typeof loadAccounts;
  private readonly sampleVideoStats: typeof batchSampleVideoStats;
  private readonly runWatchLaterManagement: typeof runAutomaticWatchLaterManagement;
  private readonly fetchVideoDetail: (aid: bigint) => Promise<unknown | null>;
  private readonly videoExists: (aid: bigint) => Promise<boolean | undefined>;
  private readonly mutateWatchLater: typeof mutateWatchLater;
  private readonly recommendationRefreshService: Pick<
    RecommendationRefreshService,
    "collectForAids"
  >;
  private readonly pendingMissingVideos = new Map<
    string,
    FavoriteFallbackMissingAid
  >();
  private readonly missingVideoCheckedAt = new Map<string, number>();
  private missingVideoPromise: Promise<void> | null = null;
  private recommendationSources: RecommendationSource[] = [];
  private readonly recommendationSpaceWaiters = new Set<() => void>();
  private recommendationRefreshPromise: Promise<void> | null = null;
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private watchLaterManagementPromise: Promise<void> | null = null;
  private readonly healthyWatchLaterAccountIds = new Set<bigint>();
  private watchLaterCycle = 0;
  private readonly watchLaterRateLimits = new Map<
    bigint,
    { lastCycle: number; cooldownUntil: number | null }
  >();
  private readonly deletedWatchLaterAids = new Set<string>();
  private readonly refusedWatchLaterChangeIds = new Set<bigint>();
  private readonly watchLaterDeleteBlockedUntil = new Map<bigint, number>();

  constructor(dependencies: MinuteHandlerDependencies = {}) {
    this.db = dependencies.database ?? Database.getInstance();
    this.accounts = dependencies.loadAccounts ?? loadAccounts;
    this.sampleVideoStats =
      dependencies.sampleVideoStats ?? batchSampleVideoStats;
    this.runWatchLaterManagement =
      dependencies.runWatchLaterManagement ?? runAutomaticWatchLaterManagement;
    this.mutateWatchLater = dependencies.mutateWatchLater ?? mutateWatchLater;
    this.fetchVideoDetail =
      dependencies.fetchVideoDetail ??
      (async (aid) => {
        const release = await sharedRecommendationApiRateLimiter.acquire();
        try {
          return await fetchVideoFullDetail({ aid: Number(aid) });
        } finally {
          release();
        }
      });
    this.videoExists =
      dependencies.videoExists ??
      (async (aid) => {
        const release = await sharedRecommendationApiRateLimiter.acquire();
        try {
          return await videoExists({ aid: aid.toString() });
        } finally {
          release();
        }
      });
    this.recommendationRefreshService =
      dependencies.recommendationRefreshService ??
      new RecommendationRefreshService({
        database: this.db,
        detailsService: new DetailsService(),
        fetchDetail: (id) =>
          typeof id === "number"
            ? fetchVideoFullDetail({ aid: id })
            : fetchVideoFullDetail({ bvid: id }),
        pidV2Whitelist: new Set(config.whitelist.recommendation.pidV2),
      });
  }

  start(): void {
    if (this.loopPromise) return;
    this.isRunning = true;
    this.healthyWatchLaterAccountIds.clear();
    this.abortController = new AbortController();
    this.loopPromise = this.loop(this.abortController.signal);
    this.watchLaterManagementPromise = this.runWatchLaterController(
      this.abortController.signal,
    );
    logger.info("Adaptive minute handler started (batch-accumulation)");
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.abortController?.abort();
    this.releaseRecommendationSpaceWaiters();
    logger.info("Adaptive minute handler stopping");
    if (this.loopPromise) {
      await this.loopPromise;
    }
    if (this.watchLaterManagementPromise) {
      await this.watchLaterManagementPromise;
    }
    if (this.recommendationRefreshPromise) {
      await this.recommendationRefreshPromise;
    }
    if (this.missingVideoPromise) {
      await this.missingVideoPromise;
    }
    this.pendingMissingVideos.clear();
    this.abortController = null;
    logger.info("Adaptive minute handler stopped");
  }

  private releaseRecommendationSpaceWaiters(): void {
    for (const resolve of this.recommendationSpaceWaiters) resolve();
    this.recommendationSpaceWaiters.clear();
  }

  private async enqueueRecommendationRefresh(
    sources: RecommendationSource[],
  ): Promise<void> {
    for (const source of sources) {
      while (
        this.recommendationSources.length >=
          MAX_PENDING_RECOMMENDATION_SOURCES &&
        this.isRunning
      ) {
        await new Promise<void>((resolve) =>
          this.recommendationSpaceWaiters.add(resolve),
        );
      }
      this.recommendationSources.push(source);
      if (!this.recommendationRefreshPromise) {
        this.recommendationRefreshPromise = Promise.resolve().then(() =>
          this.runRecommendationRefreshes(),
        );
      }
    }
  }

  private async runRecommendationRefreshes(): Promise<void> {
    try {
      while (this.recommendationSources.length > 0) {
        const sources = this.recommendationSources.splice(
          0,
          RECOMMENDATION_REFRESH_BATCH_SIZE,
        );
        this.releaseRecommendationSpaceWaiters();
        try {
          const result =
            await this.recommendationRefreshService.collectForAids(sources);
          if (result.errors > 0) {
            logger.warn(
              `Recommendation refresh had ${result.errors} unavailable source(s)`,
            );
          }
        } catch (error) {
          logger.error("Recommendation refresh failed:", error);
        }
      }
    } finally {
      this.recommendationRefreshPromise = null;
      this.releaseRecommendationSpaceWaiters();
    }
  }

  /**
   * Queue videos the favorite endpoint returned nothing for. They are checked
   * in the background so a slow detail endpoint never stalls minute sampling.
   */
  private enqueueMissingVideos(items: FavoriteFallbackMissingAid[]): void {
    const now = Date.now();
    for (const item of items) {
      const key = item.aid.toString();
      const checkedAt = this.missingVideoCheckedAt.get(key);
      if (
        checkedAt !== undefined &&
        now - checkedAt < MISSING_VIDEO_RECHECK_MS
      ) {
        continue;
      }
      if (
        !this.pendingMissingVideos.has(key) &&
        this.pendingMissingVideos.size >= MAX_PENDING_MISSING_VIDEOS
      ) {
        continue;
      }
      this.pendingMissingVideos.set(key, item);
    }
    if (this.pendingMissingVideos.size > 0 && !this.missingVideoPromise) {
      this.missingVideoPromise = Promise.resolve().then(() =>
        this.runMissingVideoChecks(),
      );
    }
  }

  private async runMissingVideoChecks(): Promise<void> {
    try {
      while (!this.abortController?.signal.aborted) {
        const next = this.pendingMissingVideos.entries().next();
        if (next.done) break;
        const [key, item] = next.value;
        this.pendingMissingVideos.delete(key);
        this.rememberMissingVideoCheck(key);
        try {
          await resolveMissingVideo(item, {
            fetchDetail: (aid) => this.fetchVideoDetail(aid),
            exists: (aid) => this.videoExists(aid),
            markDeleted: (aid, notes) =>
              this.db.markVideoDeleted({ type: "aid", aid }, notes),
            restoreToWatchLater: (aid, accountId) =>
              this.restoreToWatchLater(aid, accountId),
          });
        } catch (error) {
          logger.error(`Missing video check failed for av${item.aid}:`, error);
        }
      }
    } finally {
      this.missingVideoPromise = null;
    }
  }

  private rememberMissingVideoCheck(key: string): void {
    const now = Date.now();
    for (const [other, checkedAt] of this.missingVideoCheckedAt) {
      if (now - checkedAt >= MISSING_VIDEO_RECHECK_MS) {
        this.missingVideoCheckedAt.delete(other);
      }
    }
    this.missingVideoCheckedAt.set(key, now);
  }

  /** Put a video the user dropped from Watch Later back into that list. */
  private async restoreToWatchLater(
    aid: bigint,
    accountId: bigint,
  ): Promise<boolean> {
    const blocked = () =>
      this.refusedWatchLaterChangeIds.has(accountId) ||
      this.isWatchLaterAccountRateLimited(accountId);
    if (blocked()) return false;
    const account = this.accounts().find(
      (candidate) =>
        candidate.enableWatchLater &&
        /^\d+$/.test(candidate.uid) &&
        BigInt(candidate.uid) === accountId,
    );
    if (!account) return false;
    const signal = this.abortController?.signal;
    try {
      const code = await this.mutateWatchLater(account, aid, "add", {
        beforePost: async () => {
          if (signal?.aborted) return "stopped";
          if (blocked()) return "rate_limited";
          return undefined;
        },
      });
      if (code === 0) return true;
      if (code === -702) this.refusedWatchLaterChangeIds.add(accountId);
      logger.warn(
        `Could not add av${aid} back to Watch Later account ${accountId} (code ${code})`,
      );
    } catch (error) {
      if (error instanceof WatchLaterMutationPrePostAbortError) return false;
      logger.warn(
        `Could not add av${aid} back to Watch Later account ${accountId}:`,
        error,
      );
    }
    return false;
  }

  /**
   * Main loop with batch-accumulation.
   *
   * Non-gate videos are held until one of three flush triggers fires:
   *   1. A near-gate or interval-1 video appears among the due set
   *   2. The due set reaches {@link config.minute.claimBatchSize} (SELECT limit)
   *   3. The earliest pending video has been due for ≥ {@link BATCH_TIMEOUT_MS}
   *
   * Gate videos cause an immediate flush of the entire due set (including any
   * non-gate videos that have accumulated), so gate latency stays minimal.
   * Interval-1 videos fall due together every 75 s and leave the same way.
   */
  private async loop(signal: AbortSignal): Promise<void> {
    while (this.isRunning) {
      try {
        // Both due queries of a pass use this time: a video that falls due
        // between them is then returned by the next-due query.
        const passTime = new Date(Date.now());
        const due = await this.db.selectDueMinuteVideos(
          config.minute.claimBatchSize,
          passTime,
        );

        // ── Nothing due — sleep until the next video becomes due ──
        if (due.length === 0) {
          const nextDue = await this.db.getNextMinuteDueAt(passTime);
          const now = Date.now();
          const waitMs = nextDue
            ? Math.max(
                Math.min(nextDue.getTime() - now, MAX_SLEEP_MS),
                MIN_SLEEP_MS,
              )
            : MAX_SLEEP_MS;
          await cancellableSleep(waitMs, signal);
          continue;
        }

        // ── Evaluate flush triggers ──
        const hasGate = due.some((d) => d.nearGate);
        const isFull = due.length >= config.minute.claimBatchSize;
        const earliestDueAt = Math.min(...due.map((d) => d.dueAt.getTime()));
        const waitedLongEnough = Date.now() - earliestDueAt >= BATCH_TIMEOUT_MS;

        if (hasGate || isFull || waitedLongEnough) {
          const trigger = hasGate ? "gate" : isFull ? "full" : "timeout";
          minuteBatchesTotal.inc({ trigger });
          if (hasGate) {
            logger.debug(`Minute batch flush: gate (${due.length} video(s))`);
          } else if (isFull) {
            logger.debug(
              `Minute batch flush: full batch (${due.length} video(s))`,
            );
          } else {
            logger.debug(
              `Minute batch flush: timeout (${due.length} video(s), ` +
                `waited ${Math.round((Date.now() - earliestDueAt) / 1000)}s)`,
            );
          }

          await this.processBatch(due);
          // Immediately re-check — there may be more due videos.
          continue;
        }

        // ── Not ready to flush — sleep until timeout or next due ──
        const timeUntilTimeout =
          BATCH_TIMEOUT_MS - (Date.now() - earliestDueAt);
        const nextFutureDue = await this.db.getNextMinuteDueAt(passTime);

        let sleepMs = timeUntilTimeout;
        if (nextFutureDue) {
          // Zero or negative if it fell due while the queries ran.
          sleepMs = Math.min(sleepMs, nextFutureDue.getTime() - Date.now());
        }

        sleepMs = Math.max(Math.min(sleepMs, MAX_SLEEP_MS), MIN_SLEEP_MS);
        await cancellableSleep(sleepMs, signal);
      } catch (error) {
        logger.error("Minute handler loop error:", error);
        await cancellableSleep(5_000, signal);
      }
    }
    this.loopPromise = null;
  }

  private async runWatchLaterController(signal: AbortSignal): Promise<void> {
    while (this.isRunning) {
      const startedAt = Date.now();
      this.setHealthyWatchLaterAccounts(new Set());
      this.refusedWatchLaterChangeIds.clear();
      try {
        await this.runWatchLaterManagement(
          this.db,
          this.accounts(),
          undefined,
          {
            shouldContinue: () => this.isRunning,
            onHealthyAccounts: (accountIds) =>
              this.setHealthyWatchLaterAccounts(accountIds),
            isAccountRateLimited: (accountId) =>
              this.isWatchLaterAccountRateLimited(accountId),
            onAccountRateLimited: (accountId) =>
              this.recordWatchLaterRateLimit(accountId),
            onAccountRecovered: (accountId) =>
              this.watchLaterRateLimits.delete(accountId),
            deletedVideoAids: this.deletedWatchLaterAids,
            refusedChangeAccountIds: this.refusedWatchLaterChangeIds,
            deleteBlockedUntil: this.watchLaterDeleteBlockedUntil,
          },
        );
      } catch (error) {
        logger.error("Watch-later management failed:", error);
      }
      const nextDelay = Math.max(0, 15 * 60_000 - (Date.now() - startedAt));
      await cancellableSleep(nextDelay, signal);
      this.watchLaterCycle += 1;
    }
  }

  private setHealthyWatchLaterAccounts(accountIds: ReadonlySet<bigint>): void {
    this.healthyWatchLaterAccountIds.clear();
    for (const accountId of accountIds) {
      if (!this.isWatchLaterAccountRateLimited(accountId)) {
        this.healthyWatchLaterAccountIds.add(accountId);
      }
    }
  }

  private isWatchLaterAccountRateLimited(accountId: bigint): boolean {
    const rateLimit = this.watchLaterRateLimits.get(accountId);
    if (!rateLimit) return false;
    if (rateLimit.lastCycle === this.watchLaterCycle) return true;
    return (
      rateLimit.cooldownUntil !== null && Date.now() < rateLimit.cooldownUntil
    );
  }

  private recordWatchLaterRateLimit(accountId: bigint): void {
    const previous = this.watchLaterRateLimits.get(accountId);
    if (!previous) {
      this.watchLaterRateLimits.set(accountId, {
        lastCycle: this.watchLaterCycle,
        cooldownUntil: null,
      });
    } else if (previous.lastCycle !== this.watchLaterCycle) {
      this.watchLaterRateLimits.set(accountId, {
        lastCycle: this.watchLaterCycle,
        cooldownUntil: Date.now() + WATCH_LATER_RATE_LIMIT_COOLDOWN_MS,
      });
    }
    this.healthyWatchLaterAccountIds.delete(accountId);
  }

  /**
   * Fetch valid stats for due videos, then persist samples that meet the
   * counter-aware minute policy and advance all remaining valid coverage.
   * Listed videos that are not due are stored too when a sample helps.
   */
  async processBatch(
    due: {
      aid: bigint;
      lastView: bigint | null;
      watchLaterManagedAccountIds: bigint[];
    }[],
  ): Promise<number> {
    if (due.length === 0) return 0;
    const endBatch = minuteBatchDurationSeconds.startTimer();
    const attemptStartedAt = new Date();

    const aids = due.map((d) => d.aid);
    let samples: VideoMinuteSample[] = [];
    const missingFromFavorite: FavoriteFallbackMissingAid[] = [];
    const notDueSamples: VideoMinuteSample[] = [];
    try {
      const accounts = this.accounts();
      const observedWatchLaterAccountIdsByAid = new Map(
        due.map(
          (item) =>
            [item.aid.toString(), item.watchLaterManagedAccountIds] as const,
        ),
      );
      try {
        samples = await this.sampleVideoStats(aids, {
          batchSize: config.minute.batchSize,
          toViewAccounts: accounts,
          observedWatchLaterAccountIdsByAid,
          healthyWatchLaterAccountIds: this.healthyWatchLaterAccountIds,
          onWatchLaterToViewAccountFailure: (accountId) => {
            this.healthyWatchLaterAccountIds.delete(accountId);
          },
          onWatchLaterToViewAccountRateLimit: (accountId) => {
            this.recordWatchLaterRateLimit(accountId);
          },
          onFavoriteFallbackMissing: (missing) => {
            missingFromFavorite.push(...missing);
          },
          onUnrequestedWatchLaterSamples: (unrequested) => {
            notDueSamples.push(...unrequested);
          },
        });
      } catch (error) {
        logger.error("Minute stats batch request failed:", error);
        minuteSamplesTotal.inc({ outcome: "failed" }, aids.length);
        await this.db.advanceFailedMinuteVideos(aids, attemptStartedAt);
        return aids.length;
      }

      const changed: VideoMinuteSample[] = [];
      const suppressedSamples: PersistableVideoMinuteSample[] = [];
      const samplesByAid = new Map<string, PersistableVideoMinuteSample>();
      const invalidAids = new Set<string>();

      for (const sample of samples) {
        const key = sample.aid.toString();
        if (!isPersistableVideoMinuteSample(sample)) {
          invalidAids.add(key);
          continue;
        }
        if (samplesByAid.has(key)) {
          invalidAids.add(key);
          continue;
        }
        samplesByAid.set(key, sample);
      }

      let previousSamples: Map<bigint, PersistableVideoMinuteSample>;
      try {
        previousSamples = await this.db.getLatestVideoMinuteSamples(
          [...samplesByAid]
            .filter(([key]) => !invalidAids.has(key))
            .map(([, sample]) => sample.aid),
        );
      } catch (error) {
        minuteSamplesTotal.inc({ outcome: "failed" }, aids.length);
        throw error;
      }
      for (const [key, sample] of samplesByAid) {
        if (invalidAids.has(key)) continue;
        const previous = previousSamples.get(sample.aid) ?? null;
        if (shouldPersistMinuteSample(previous, sample)) {
          changed.push(sample);
        } else {
          suppressedSamples.push(sample);
        }
      }

      const failedAids = aids.filter(
        (aid) =>
          !samplesByAid.has(aid.toString()) || invalidAids.has(aid.toString()),
      );

      const early = await this.selectEarlySamples(notDueSamples);
      // One insert, so its rows are locked in one AID-ordered pass.
      const rows = [...changed, ...early];

      if (rows.length > 0) {
        try {
          const persisted =
            await this.db.insertVideoMinuteSamplesWithGateCrossings(rows);
          if (changed.length > 0) {
            minuteSamplesTotal.inc({ outcome: "persisted" }, changed.length);
          }
          if (early.length > 0) {
            minuteSamplesTotal.inc({ outcome: "early" }, early.length);
          }
          if (persisted.gateCrossingsError !== undefined) {
            logger.error(
              "Minute gate crossing lookup failed:",
              persisted.gateCrossingsError,
            );
          }
          if (persisted.gateCrossings.length > 0) {
            await this.enqueueRecommendationRefresh([
              ...new Map(
                persisted.gateCrossings.map((crossing) => [
                  crossing.aid,
                  { aid: crossing.aid },
                ]),
              ).values(),
            ]);
          }
        } catch (error) {
          logger.error("Minute sample write failed:", error);
          // With only early rows lost, the due videos are handled as usual.
          if (changed.length > 0) {
            minuteSamplesTotal.inc({ outcome: "failed" }, aids.length);
            await this.db.advanceFailedMinuteVideos(aids, attemptStartedAt);
            return aids.length;
          }
        }
      }

      if (suppressedSamples.length > 0) {
        try {
          await this.db.advanceSuppressedMinuteSamples(suppressedSamples);
        } catch (error) {
          minuteSamplesTotal.inc(
            { outcome: "failed" },
            suppressedSamples.length + failedAids.length,
          );
          throw error;
        }
        minuteSamplesTotal.inc(
          { outcome: "suppressed" },
          suppressedSamples.length,
        );
      }

      if (failedAids.length > 0) {
        logger.warn(`Minute stats response missed ${failedAids.length} aid(s)`);
        minuteSamplesTotal.inc({ outcome: "failed" }, failedAids.length);
        await this.db.advanceFailedMinuteVideos(failedAids, attemptStartedAt);
      }

      this.enqueueMissingVideos(missingFromFavorite);
      return aids.length;
    } finally {
      endBatch();
    }
  }

  /** The samples of videos that are not due which are worth storing now. */
  private async selectEarlySamples(
    samples: VideoMinuteSample[],
  ): Promise<PersistableVideoMinuteSample[]> {
    if (samples.length === 0) return [];
    try {
      const baselines = await this.db.getEarlyMinuteSampleBaselines(
        samples.map((sample) => sample.aid),
      );
      return samples.filter(
        (sample): sample is PersistableVideoMinuteSample => {
          const baseline = baselines.get(sample.aid);
          return (
            baseline !== undefined &&
            isPersistableVideoMinuteSample(sample) &&
            shouldPersistEarlyMinuteSample(baseline, sample, config.minute)
          );
        },
      );
    } catch (error) {
      // The due videos of this batch must not depend on the extra ones.
      logger.error("Early minute sample lookup failed:", error);
      return [];
    }
  }
}
