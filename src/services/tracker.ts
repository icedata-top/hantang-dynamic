import { isAccountAuthError, isRiskControlError } from "../api/client";
import { fetchFollowingList } from "../api/relation";
import { generateBiliTicket } from "../api/signatures/biliTicket";
import { config } from "../config";
import type { AccountContext } from "../core/account";
import { Database } from "../database";
import {
  dynamicsSeenTotal,
  fetchCycleDurationSeconds,
  fetchCyclesTotal,
  lastSuccessfulFetchTimestampSeconds,
  videosProcessedTotal,
} from "../metrics/registry";
import type { BiliDynamicCard, VideoData } from "../types";
import { sleep } from "../utils/datetime";
import { exportData } from "../utils/exporter/exporter";
import { logger } from "../utils/logger";
import { notifyNewVideos } from "../utils/notifier/notifier";
import { DetailsService, type RelatedVideoWorkItem } from "./details.service";
import { DynamicsService } from "./dynamics.service";

/** First wait after bilibili's risk control refuses the tracker's requests. */
const RISK_CONTROL_FIRST_PAUSE_MS = 4 * 3600 * 1000;
/** Wait before each further retry while risk control keeps refusing. */
const RISK_CONTROL_REPEAT_PAUSE_MS = 24 * 3600 * 1000;

interface PendingRetry {
  workItem: RelatedVideoWorkItem;
  depth: number;
  processRelated: boolean;
  key: string;
  attempts: number;
  nextAt: number;
  seenRelatedCandidates: Set<string>;
}

export class DynamicTracker {
  private account: AccountContext;
  private isRunning = false;
  private dynamicsService: DynamicsService;
  private detailsService: DetailsService;
  private pendingRetries = new Map<string, PendingRetry>();
  /** Videos given up on in this traversal because their requests got no answer. */
  private transportDroppedCount = 0;
  /** Videos given up on in this traversal because the database failed. */
  private databaseDroppedCount = 0;
  private db = Database.getInstance();
  private retrospectiveTimer: ReturnType<typeof setInterval> | null = null;
  private followingStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private followingTimer: ReturnType<typeof setInterval> | null = null;
  private pageWatchdog: ReturnType<typeof setInterval> | null = null;
  /** Until this time (ms) the tracker sends no requests after risk control. */
  private pausedUntil = 0;
  /** Risk-control pauses since the last successful run. */
  private riskControlPauses = 0;
  /** Background tasks currently running or waiting out a pause. */
  private activeBackgroundTasks = new Set<string>();

  constructor(account: AccountContext) {
    this.account = account;
    this.dynamicsService = new DynamicsService(account);
    this.detailsService = new DetailsService({
      webInterfaceClient: account.webInterfaceClient,
      lookupCookieJar: account.cookieJar,
    });
  }

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;

    await this.initialize();
    this.startRetrospectiveSchedule();
    this.startFollowingSyncSchedule();

    while (this.isRunning) {
      await this.waitWhilePaused();
      if (!this.isRunning) break;
      const uid = this.account.uid || "unknown";
      const endFetchCycle = fetchCycleDurationSeconds.startTimer({ uid });
      try {
        const completed = await this.checkDynamics();
        endFetchCycle();
        if (!completed) {
          fetchCyclesTotal.inc({ uid, result: "error" });
          await sleep(config.application.fetchInterval);
          continue;
        }
        fetchCyclesTotal.inc({ uid, result: "success" });
        lastSuccessfulFetchTimestampSeconds.set({ uid }, Date.now() / 1000);
        this.riskControlPauses = 0;

        await sleep(config.application.fetchInterval);
      } catch (error) {
        endFetchCycle();
        fetchCyclesTotal.inc({ uid, result: "error" });
        if (isRiskControlError(error)) {
          this.pauseForRiskControl("feed check", error);
          continue;
        }
        if (isAccountAuthError(error)) {
          logger.error(
            `[uid=${this.account.uid}] Authenticated tracker disabled: ${error.message}`,
          );
          this.stop();
          break;
        }
        logger.error(`[uid=${this.account.uid}] Tracker error:`, error);
        if (error instanceof Error) {
          logger.error(error.stack);
        }
        this.account.stateManager.updateUA();
        await sleep(3600);
      }
    }
  }

  stop() {
    this.isRunning = false;
    if (this.retrospectiveTimer) {
      clearInterval(this.retrospectiveTimer);
      this.retrospectiveTimer = null;
    }
    if (this.followingStartupTimer) {
      clearTimeout(this.followingStartupTimer);
      this.followingStartupTimer = null;
    }
    if (this.followingTimer) {
      clearInterval(this.followingTimer);
      this.followingTimer = null;
    }
    this.stopPageWatchdog();
  }

  /**
   * Stop sending requests for a while after risk control: 4 h the first time,
   * then 24 h per further refusal until a run succeeds again. Several tasks
   * can hit risk control at once; only the first one starts a pause.
   */
  private pauseForRiskControl(source: string, error: Error) {
    if (this.pausedUntil > Date.now()) return;
    const pauseMs =
      this.riskControlPauses === 0
        ? RISK_CONTROL_FIRST_PAUSE_MS
        : RISK_CONTROL_REPEAT_PAUSE_MS;
    this.riskControlPauses++;
    this.pausedUntil = Date.now() + pauseMs;
    this.stopPageWatchdog();
    logger.warn(
      `[uid=${this.account.uid}] Risk control during ${source}; pausing the tracker for ` +
        `${pauseMs / 3600_000}h, next retry at ${new Date(this.pausedUntil).toISOString()}: ${error.message}`,
    );
  }

  private async waitWhilePaused() {
    while (this.isRunning && this.pausedUntil > Date.now()) {
      await sleep(this.pausedUntil - Date.now());
    }
  }

  /**
   * Run a scheduled task, waiting out risk-control pauses and retrying it
   * after each one. A run already in progress or waiting is not doubled.
   */
  private async runPausable(
    name: string,
    task: () => Promise<void>,
  ): Promise<void> {
    if (this.activeBackgroundTasks.has(name)) return;
    this.activeBackgroundTasks.add(name);
    try {
      while (this.isRunning) {
        await this.waitWhilePaused();
        if (!this.isRunning) return;
        try {
          await task();
          this.riskControlPauses = 0;
          return;
        } catch (error) {
          if (!isRiskControlError(error)) throw error;
          this.pauseForRiskControl(name, error);
        }
      }
    } finally {
      this.activeBackgroundTasks.delete(name);
    }
  }

  private async initialize() {
    // Initialize BiliTicket
    if (!this.account.stateManager.isTicketValid()) {
      logger.debug(
        `[uid=${this.account.uid}] Generating initial BiliTicket...`,
      );
      const ticketData = await generateBiliTicket();
      if (ticketData) {
        this.account.stateManager.updateTicket(
          ticketData.ticket,
          ticketData.expiresAt,
        );
        logger.info(
          `[uid=${this.account.uid}] BiliTicket initialized successfully`,
        );
      } else {
        logger.debug(
          `[uid=${this.account.uid}] Failed to initialize BiliTicket, continuing without it`,
        );
      }
    } else {
      logger.debug(`[uid=${this.account.uid}] Using existing valid BiliTicket`);
    }
  }

  private startPageWatchdog(page: number, cards: number) {
    this.stopPageWatchdog();
    const startedAt = Date.now();
    this.pageWatchdog = setInterval(() => {
      logger.warn(
        `[uid=${this.account.uid}] Page ${page} still processing after ` +
          `${Math.round((Date.now() - startedAt) / 1000)}s (${cards} cards)`,
      );
    }, 60_000);
  }

  private stopPageWatchdog() {
    if (this.pageWatchdog) clearInterval(this.pageWatchdog);
    this.pageWatchdog = null;
  }

  /**
   * Walk the feed from the saved frontier. Returns false when some videos could
   * not be checked because their requests got no answer, or videos or posts
   * could not be stored because the database failed: the frontier then stays
   * where it was so the next cycle goes over them again.
   */
  private async checkDynamics(): Promise<boolean> {
    this.transportDroppedCount = 0;
    this.databaseDroppedCount = 0;
    let unsavedPostCount = 0;
    const stateManager = this.account.stateManager;
    const minTimestamp =
      Date.now() / 1000 - config.application.maxHistoryDays * 86400;

    const minDynamicId = stateManager.lastFeedDynamicId;
    let maxDynamicId = minDynamicId;
    let pageNumber = 0;
    logger.info(
      `[uid=${this.account.uid}] Checking dynamics after ${minDynamicId}`,
    );

    const stream = this.dynamicsService.fetchDynamicsStream({
      minDynamicId,
      minTimestamp,
    });
    for await (const page of stream) {
      const { cards } = page;
      this.startPageWatchdog(++pageNumber, cards.length);
      logger.info(
        `[uid=${this.account.uid}] Got new dynamic page: ${cards.length} cards`,
      );
      for (const card of cards) {
        dynamicsSeenTotal.inc({
          uid: this.account.uid || "unknown",
          type: String(card.desc.type),
        });
      }
      const saved = await Promise.all(
        cards.map((card) => this.detailsService.saveDynamic(card)),
      );
      unsavedPostCount += saved.filter((ok) => ok === false).length;
      const processedVideos = await this.processPage(
        cards.filter((card) => card.desc.type === 8 || card.desc.type === 1),
      );
      if (processedVideos.length > 0) {
        videosProcessedTotal.inc(
          { uid: this.account.uid || "unknown" },
          processedVideos.length,
        );
        await exportData(processedVideos);
        await notifyNewVideos(processedVideos);
      }
      await this.drainRetries();
      if (page.maxDynamicId > maxDynamicId) maxDynamicId = page.maxDynamicId;
    }
    await this.flushRetries();
    this.stopPageWatchdog();
    const failures = [
      this.transportDroppedCount > 0 &&
        `${this.transportDroppedCount} video(s) could not be reached`,
      this.databaseDroppedCount > 0 &&
        `${this.databaseDroppedCount} video(s) failed on the database`,
      unsavedPostCount > 0 &&
        `${unsavedPostCount} post(s) could not be saved to the database`,
    ].filter(Boolean);
    if (failures.length > 0) {
      logger.warn(
        `[uid=${this.account.uid}] ${failures.join(", ")}; keeping the saved position and retrying the cycle in ${config.application.fetchInterval}ms`,
      );
      return false;
    }
    // Only a completed traversal establishes a safe frontier.
    if (maxDynamicId > minDynamicId)
      stateManager.updateLastFeedDynamicId(maxDynamicId);
    return true;
  }

  private async processPage(
    dynamics: Array<BiliDynamicCard | RelatedVideoWorkItem>,
    depth = 0,
    seenRelatedCandidates = new Set<string>(),
  ): Promise<VideoData[]> {
    const results: VideoData[] = [];
    const relatedQueue: RelatedVideoWorkItem[] = [];

    const features = config.processing?.features;
    const enableRelatedExpansion =
      features?.enableRelatedExpansion ??
      features?.enableRecommendation ??
      false;
    const maxDepth =
      features?.maxRelatedExpansionDepth ??
      features?.maxRecommendationDepth ??
      1;
    const expandRelated = enableRelatedExpansion && depth < maxDepth;

    for (const dynamic of dynamics) {
      const key = this.getRelatedCandidateKey(dynamic);
      if (key) {
        seenRelatedCandidates.add(key);
      }
    }

    const workItems = dynamics.map((dynamic) =>
      "dynamic" in dynamic ? dynamic : { dynamic, pidV2: undefined },
    );
    const prefetchedKeys = new Set<string>();
    const ids: Array<string | number | bigint> = [];
    for (const item of workItems) {
      if (item.dynamic.desc.type === 1) continue;
      const key = this.getRelatedCandidateKey(item);
      if (!key) continue;
      prefetchedKeys.add(key);
      ids.push(key.startsWith("bvid:") ? key.slice(5) : key.slice(4));
    }
    let processed = new Set<string>();
    try {
      processed = await this.db.getProcessedVideoIds(ids);
    } catch (error) {
      if (isAccountAuthError(error)) throw error;
      prefetchedKeys.clear();
      logger.warn("Batch processed-video check failed:", error);
    }

    const concurrency = Math.min(
      Math.max(1, config.application.concurrencyLimit),
      32,
    );

    // Process in bounded batches instead of spawning hundreds of tasks.
    for (let index = 0; index < workItems.length; index += concurrency) {
      const batch = workItems.slice(index, index + concurrency);
      const processResults = await Promise.allSettled(
        batch.map(async (workItem) => {
          const key = this.getRelatedCandidateKey(workItem);
          if (key && prefetchedKeys.has(key) && processed.has(key)) {
            return null;
          }
          try {
            const result = await this.detailsService.processVideo(
              workItem.dynamic,
              {
                pidV2: workItem.pidV2,
                cover43: workItem.cover43,
                processRelated: expandRelated,
                skipCacheCheck: key !== null && prefetchedKeys.has(key),
              },
            );
            return { workItem, ...result };
          } catch (error) {
            if (isAccountAuthError(error)) {
              throw error;
            }
            logger.error(
              `Error processing video ${this.getRelatedCandidateKey(workItem) ?? "unknown"}:`,
              error,
            );
            return {
              workItem,
              video: null,
              relatedVideos: [],
              failed: true,
            };
          }
        }),
      );

      for (const result of processResults) {
        if (result.status === "rejected") {
          if (isAccountAuthError(result.reason)) {
            throw result.reason;
          }
          logger.error("Error processing dynamic:", result.reason);
          continue;
        }

        if (!result.value) continue;
        const { workItem, video, relatedVideos, failed } = result.value;
        if (failed) {
          this.enqueueRetry(
            workItem,
            depth,
            expandRelated,
            seenRelatedCandidates,
          );
          continue;
        }
        if (video) {
          results.push(video);
          relatedQueue.push(
            ...this.dedupeRelatedCandidates(
              relatedVideos,
              seenRelatedCandidates,
            ),
          );
        }
      }
    }

    // Recursive processing for related videos
    if (relatedQueue.length > 0) {
      const relatedResults = await this.processPage(
        relatedQueue,
        depth + 1,
        seenRelatedCandidates,
      );
      results.push(...relatedResults);
    }

    // log the processResults
    logger.info(
      `Original dynamic count: ${dynamics.length}, Added video count: ${results.length}`,
    );

    return results;
  }

  private enqueueRetry(
    workItem: RelatedVideoWorkItem,
    depth: number,
    processRelated: boolean,
    seenRelatedCandidates: Set<string>,
  ): void {
    const key = this.getRelatedCandidateKey(workItem);
    if (!key || this.pendingRetries.has(key)) return;
    this.pendingRetries.set(key, {
      workItem,
      depth,
      processRelated,
      key,
      attempts: 0,
      nextAt: Date.now() + config.application.apiWaitTime,
      seenRelatedCandidates,
    });
    logger.warn(`[uid=${this.account.uid}] Queued ${key} for retry`);
  }

  private async drainRetries(force = false): Promise<void> {
    const due = [...this.pendingRetries.values()].filter(
      (item) => force || item.nextAt <= Date.now(),
    );
    const recovered: VideoData[] = [];
    for (const item of due) {
      this.pendingRetries.delete(item.key);
      const {
        video,
        relatedVideos,
        failed,
        transportFailure,
        databaseFailure,
      } = await this.detailsService.processVideo(item.workItem.dynamic, {
        pidV2: item.workItem.pidV2,
        cover43: item.workItem.cover43,
        processRelated: item.processRelated,
      });
      if (failed) {
        const attempts = item.attempts + 1;
        if (attempts >= config.application.apiRetryTimes) {
          logger.error(
            `[uid=${this.account.uid}] Dropping ${item.key} after ${attempts} retries`,
          );
          if (transportFailure) this.transportDroppedCount++;
          if (databaseFailure) this.databaseDroppedCount++;
        } else {
          this.pendingRetries.set(item.key, {
            ...item,
            attempts,
            nextAt: Date.now() + config.application.apiWaitTime,
          });
        }
        continue;
      }
      if (!video) continue;
      recovered.push(video);
      if (item.processRelated && relatedVideos.length > 0) {
        recovered.push(
          ...(await this.processPage(
            relatedVideos,
            item.depth + 1,
            item.seenRelatedCandidates,
          )),
        );
      }
    }

    if (recovered.length > 0) {
      videosProcessedTotal.inc(
        { uid: this.account.uid || "unknown" },
        recovered.length,
      );
      await exportData(recovered);
      await notifyNewVideos(recovered);
    }
  }

  private async flushRetries(): Promise<void> {
    // drainRetries() only picks due items, so sleep first and force the drain.
    // The attempt budget lives in drainRetries(), not in a pass count here.
    while (this.pendingRetries.size > 0) {
      await sleep(config.application.apiWaitTime);
      await this.drainRetries(true);
    }
  }

  private dedupeRelatedCandidates(
    candidates: RelatedVideoWorkItem[],
    seenCandidates: Set<string>,
  ): RelatedVideoWorkItem[] {
    const deduped: RelatedVideoWorkItem[] = [];

    for (const candidate of candidates) {
      const key = this.getRelatedCandidateKey(candidate);
      if (!key || seenCandidates.has(key)) {
        continue;
      }

      seenCandidates.add(key);
      deduped.push(candidate);
    }

    return deduped;
  }

  private getRelatedCandidateKey(
    input: BiliDynamicCard | RelatedVideoWorkItem,
  ): string | null {
    const candidate = "dynamic" in input ? input.dynamic : input;
    const bvid = candidate.desc?.bvid;
    if (bvid) {
      return `bvid:${bvid}`;
    }

    const aid = candidate.desc?.rid;
    if (aid) {
      return `aid:${aid.toString()}`;
    }

    return null;
  }

  async runRetrospective() {
    if (!this.isRunning) return;

    const retrospectiveDays = config.application.retrospectiveDays || 30;
    const minTimestamp = Date.now() / 1000 - retrospectiveDays * 86400;

    logger.info(
      `[uid=${this.account.uid}] Starting retrospective scan for past ${retrospectiveDays} days`,
    );

    const stream = this.dynamicsService.fetchDynamicsStream({
      minDynamicId: 0n,
      minTimestamp,
    });
    let pageNumber = 0;
    for await (const { cards } of stream) {
      logger.info(
        `[uid=${this.account.uid}] Retrospective page: ${cards.length} cards`,
      );
      this.startPageWatchdog(++pageNumber, cards.length);
      await Promise.all(
        cards.map((card) => this.detailsService.saveDynamic(card)),
      );
      await this.processPage(
        cards.filter((card) => card.desc.type === 8 || card.desc.type === 1),
      );
    }

    await this.flushRetries();
    this.stopPageWatchdog();
    logger.info(`[uid=${this.account.uid}] Retrospective scan completed`);
  }

  startRetrospectiveSchedule() {
    const interval =
      config.application.retrospectiveInterval || 7 * 24 * 3600 * 1000;

    this.retrospectiveTimer = setInterval(() => {
      this.runPausable("retrospective scan", () =>
        this.runRetrospective(),
      ).catch((err) => {
        if (isAccountAuthError(err)) {
          logger.error(
            `[uid=${this.account.uid}] Retrospective auth failure; disabling tracker: ${err.message}`,
          );
          this.stop();
          return;
        }
        logger.error("Retrospective error:", err);
      });
    }, interval);

    logger.info(
      `[uid=${this.account.uid}] Retrospective scan scheduled every ${interval / 86400000} days`,
    );
  }

  /**
   * Sync followed_by / is_following by fetching this account's following list from Bilibili.
   */
  async syncFollowingStatus(): Promise<void> {
    if (!this.isRunning) return;

    const uid = this.account.uid;
    if (!uid) {
      logger.warn(
        "Cannot sync following status: uid not available for this account",
      );
      return;
    }

    logger.info(`[uid=${uid}] Syncing following status from Bilibili...`);
    try {
      const followings = await fetchFollowingList(
        uid,
        true,
        this.account.relationClient,
      );
      const followingIds = new Set(followings.map((f) => f.mid.toString()));
      await this.db.syncFollowingStatus(uid, followingIds);
      this.account.stateManager.updateFollowingSync();
      logger.info(
        `[uid=${uid}] Following status synced: ${followingIds.size} users marked as followed`,
      );
    } catch (error) {
      if (isRiskControlError(error)) throw error;
      if (isAccountAuthError(error)) {
        logger.error(
          `[uid=${uid}] Following sync auth failure; disabling tracker: ${error.message}`,
        );
        this.stop();
        return;
      }
      logger.error(`[uid=${uid}] Failed to sync following status:`, error);
    }
  }

  startFollowingSyncSchedule() {
    const intervalMs = 24 * 3600 * 1000;
    const lastSync = this.account.stateManager.lastFollowingSync ?? 0;
    const elapsed = Date.now() - lastSync;

    if (elapsed >= intervalMs) {
      // Never synced, or overdue — delay 30s to avoid hitting API right at startup
      this.followingStartupTimer = setTimeout(
        () => this.runFollowingSync(),
        30_000,
      );
      logger.info(
        lastSync === 0
          ? `[uid=${this.account.uid}] Following status sync scheduled in 30s (first run)`
          : `[uid=${this.account.uid}] Following status sync scheduled in 30s (overdue by ${Math.round((elapsed - intervalMs) / 3600_000)}h)`,
      );
    } else {
      logger.info(
        `[uid=${this.account.uid}] Following status sync skipped at startup (last ran ${Math.round(elapsed / 3600_000)}h ago, next in ${Math.round((intervalMs - elapsed) / 3600_000)}h)`,
      );
    }

    this.followingTimer = setInterval(
      () => this.runFollowingSync(),
      intervalMs,
    );
  }

  private runFollowingSync() {
    this.runPausable("following sync", () => this.syncFollowingStatus()).catch(
      (err) => logger.error("Following sync error:", err),
    );
  }
}
