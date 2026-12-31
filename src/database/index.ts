import { Pool } from "pg";
import { config } from "../config/index.js";
import {
  dbPoolConnections,
  dbQueryDurationSeconds,
  dbQueryErrorsTotal,
} from "../metrics/registry.js";
import type {
  SubtitleState,
  VideoSubtitleRow,
} from "../types/bilibili/subtitle.js";
import type {
  DatabaseStats,
  DiscoveredUserData,
  DynamicData,
  UserData,
  UserProfileSnapshot,
  UserStatsUpdate,
  VideoSnapshot,
} from "../types/models/database.js";
import type {
  DailyCollectionCandidate,
  EarlyMinuteSampleBaseline,
  PersistableVideoMinuteSample,
  VideoMinuteSample,
} from "../types/models/minute.js";
import type { VideoData } from "../types/models/video.js";
import { logger } from "../utils/logger.js";
import { retryTransient } from "../utils/retry.js";

export type { PidV2Name } from "./pidV2Names.js";
export type {
  BvidListQuery,
  ProcessedVideoBatchItem,
  ProcessedVideoMetadata,
  ProcessedVideoMetadataCandidate,
  ProcessedVideoMetadataSweep,
  ProcessedVideoRecommendationRefresh,
  VideoDeletionNotes,
  VideoIdentity,
} from "./videos.js";

function quotePostgresIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function extractSqlText(query: unknown): string {
  if (typeof query === "string") return query;
  if (
    query &&
    typeof query === "object" &&
    "text" in query &&
    typeof query.text === "string"
  ) {
    return query.text;
  }
  return "";
}

function queryOperationLabel(query: unknown): string {
  const sql = extractSqlText(query)
    .replace(/--.*$/gm, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim()
    .toLowerCase();

  const keyword = sql.match(/^[a-z]+/)?.[0] ?? "unknown";
  const tableMatch = sql.match(
    /\b(?:from|into|update|join|table|index on)\s+("?[\w.]+"?)/,
  );
  const table = tableMatch?.[1]?.replace(/"/g, "") ?? "";

  return table ? `${keyword} ${table}` : keyword;
}

// Import operation modules
import {
  advanceFailedMinuteVideos,
  advanceSuppressedMinuteSamples,
  getNextMinuteDueAt,
  refreshVideoCollectionStateFromDaily,
  selectDueMinuteVideos,
} from "./collectionState.js";
import { getCachedForwardBvid, saveDynamic } from "./dynamics.js";
import { type PidV2Name, upsertPidV2Names } from "./pidV2Names.js";
import { initializeSchema } from "./schema/index.js";
import { upgradeVideoHistoryTagIdentitySchema } from "./schema/video_history.js";
import { getDailyRefreshCoverage, getStats } from "./stats.js";
import {
  cidHasAiSubtitle,
  cidHasManualSubtitle,
  getSubtitlesByAid,
  getSubtitlesByCid,
  recordSubtitleFailure,
  type SubtitleJob,
  selectNextSubtitleJob,
  type UpsertSubtitleInput,
  type UpsertSubtitleResult,
  updateSubtitleState,
  upsertSubtitlesBatch,
} from "./subtitles.js";
import {
  addDiscoveredUser,
  getTopDiscoveredUsers,
  getUserProfileHistory,
  hasUser,
  syncFollowingStatus,
  updateUserStats,
} from "./users.js";
import { getDailyCollectionCandidates } from "./videoDaily.js";
import {
  getEarlyMinuteSampleBaselines,
  getLatestVideoMinuteSamples,
  insertVideoMinuteSamples,
  insertVideoMinuteSamplesWithGateCrossings,
  type VideoMinuteInsertResult,
} from "./videoMinute.js";
import {
  type BvidListQuery,
  getAllProcessedIds,
  getBvidList,
  getMarkedVideo,
  getMarkedVideosWithDailyGain,
  getProcessedVideoAids,
  getProcessedVideoAidsMissingPidV2,
  getProcessedVideoIds,
  getProcessedVideoMetadataCandidates,
  getProcessedVideoMetadataUpperAid,
  getProcessedVideos,
  getUnexportedVideos,
  getVideoHistory,
  hasProcessedVideo,
  hasProcessedVideoById,
  markVideoDeleted,
  markVideoProcessedWithCollectionState,
  markVideosProcessedWithCollectionState,
  type ProcessedVideoBatchItem,
  type ProcessedVideoMetadata,
  type ProcessedVideoMetadataCandidate,
  type ProcessedVideoMetadataSweep,
  type ProcessedVideoRecommendationRefresh,
  refreshProcessedVideosFromRecommendations,
  unmarkVideo,
  updateProcessedVideoMetadata,
  type VideoDeletionNotes,
  type VideoIdentity,
} from "./videos.js";
import {
  getDesiredWatchLaterSet,
  syncWatchLaterSnapshot,
} from "./watchLater.js";

/**
 * PostgreSQL database manager - singleton pattern
 * Manages database connection pool, schema initialization, and CRUD operations
 */
export class Database {
  private static instance: Database | null = null;
  private pool: Pool | null = null;
  private poolMetricsTimer: NodeJS.Timeout | null = null;

  private constructor() {}

  /**
   * Get the singleton instance
   */
  public static getInstance(): Database {
    if (!Database.instance) {
      Database.instance = new Database();
    }
    return Database.instance;
  }

  /**
   * Initialize the database connection pool.
   *
   * Schema initialization is opt-in so normal startup only connects to an
   * already initialized database.
   */
  public async init(
    url: string = config.database.url,
    options: { initializeSchema?: boolean } = {},
  ): Promise<void> {
    if (this.pool) {
      logger.warn("Database already initialized");
      return;
    }

    logger.info("Initializing PostgreSQL connection pool");

    try {
      const schema = config.database.schema;

      // Create connection pool
      this.pool = new Pool({
        connectionString: url,
        max: config.database.poolSize,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
        // Startup options run before pg exposes the client to pool queries.
        // A pool "connect" hook cannot be awaited and can race the first query.
        options: `-c search_path=${quotePostgresIdentifier(schema)}`,
      });
      this.wrapPoolQuery(this.pool);
      this.startPoolMetricsSampler(this.pool);

      // Test connection
      const client = await this.pool.connect();
      client.release();

      if (options.initializeSchema === true) {
        await initializeSchema(this.pool, schema);
      }
      logger.info("PostgreSQL initialized successfully");
    } catch (error) {
      logger.error("Failed to initialize PostgreSQL:", error);
      throw error;
    }
  }

  /**
   * Ensure pool is available
   */
  private ensurePool(): Pool {
    if (!this.pool) {
      throw new Error("Database not initialized");
    }
    return this.pool;
  }

  private wrapPoolQuery(pool: Pool): void {
    const originalQuery = pool.query.bind(pool) as (
      ...args: unknown[]
    ) => unknown;

    pool.query = ((...args: unknown[]): unknown => {
      const callbackCandidate = args[args.length - 1];
      if (typeof callbackCandidate === "function") {
        return originalQuery(...args);
      }

      const operation = queryOperationLabel(args[0]);
      const endQuery = dbQueryDurationSeconds.startTimer({ operation });

      try {
        const result = originalQuery(...args);
        if (result && typeof (result as Promise<unknown>).then === "function") {
          return (result as Promise<unknown>)
            .catch((error) => {
              dbQueryErrorsTotal.inc({ operation });
              throw error;
            })
            .finally(() => {
              endQuery();
            });
        }

        endQuery();
        return result;
      } catch (error) {
        dbQueryErrorsTotal.inc({ operation });
        endQuery();
        throw error;
      }
    }) as Pool["query"];
  }

  private startPoolMetricsSampler(pool: Pool): void {
    const sample = () => {
      dbPoolConnections.set({ state: "total" }, pool.totalCount);
      dbPoolConnections.set({ state: "idle" }, pool.idleCount);
      dbPoolConnections.set({ state: "waiting" }, pool.waitingCount);
    };

    sample();
    this.poolMetricsTimer = setInterval(sample, 15_000);
    this.poolMetricsTimer.unref();
  }

  // ===== Video Operations =====

  /**
   * Check if a video has been processed
   */
  public async hasProcessedVideo(bvid: string): Promise<boolean> {
    return retryTransient(
      () => hasProcessedVideo(this.ensurePool(), bvid),
      config.application.apiRetryTimes,
      config.application.apiWaitTime,
      `hasProcessedVideo ${bvid}`,
    );
  }

  /**
   * Check if a video has been processed by ID (AID or BVID)
   */
  public async hasProcessedVideoById(
    id: string | number | bigint,
  ): Promise<boolean> {
    return retryTransient(
      () => hasProcessedVideoById(this.ensurePool(), id),
      config.application.apiRetryTimes,
      config.application.apiWaitTime,
      `hasProcessedVideoById ${id}`,
    );
  }

  public async getProcessedVideoIds(
    ids: ReadonlyArray<string | number | bigint>,
  ): Promise<Set<string>> {
    return getProcessedVideoIds(this.ensurePool(), ids);
  }

  /**
   * Get all processed video IDs of a specific type (aid or bvid)
   */
  public async getAllProcessedIds(type: "aid" | "bvid"): Promise<Set<string>> {
    return getAllProcessedIds(this.ensurePool(), type);
  }

  public async getProcessedVideoAids(
    aids: ReadonlyArray<bigint>,
  ): Promise<Set<bigint>> {
    return getProcessedVideoAids(this.ensurePool(), aids);
  }

  public async getProcessedVideoAidsMissingPidV2(
    aids: ReadonlyArray<bigint>,
  ): Promise<Set<bigint>> {
    return getProcessedVideoAidsMissingPidV2(this.ensurePool(), aids);
  }

  /** Apply the standalone TAG identity and cover43 history upgrade. */
  public async upgradeVideoHistory(): Promise<void> {
    await upgradeVideoHistoryTagIdentitySchema(this.ensurePool());
  }

  public async refreshProcessedVideosFromRecommendations(
    videos: ReadonlyArray<ProcessedVideoRecommendationRefresh>,
  ): Promise<number> {
    return refreshProcessedVideosFromRecommendations(this.ensurePool(), videos);
  }

  public async upsertPidV2Names(
    names: ReadonlyArray<PidV2Name>,
  ): Promise<number> {
    return upsertPidV2Names(this.ensurePool(), names);
  }

  /**
   * Mark a video as deleted, preserving existing fields.
   * Optionally records the API error code and message in notes.
   */
  public async markVideoDeleted(
    identity: VideoIdentity,
    notes?: VideoDeletionNotes,
  ): Promise<bigint> {
    return markVideoDeleted(this.ensurePool(), identity, notes);
  }

  public async getMarkedVideosWithDailyGain(date: string): Promise<string[]> {
    return getMarkedVideosWithDailyGain(this.ensurePool(), date);
  }

  public async getMarkedVideo(
    identity: VideoIdentity,
  ): Promise<VideoData | null> {
    return getMarkedVideo(this.ensurePool(), identity);
  }

  public async unmarkVideo(video: VideoData, passes: boolean): Promise<void> {
    return unmarkVideo(this.ensurePool(), video, passes);
  }

  /**
   * Persist a processed video and its collection state in one transaction.
   */
  public async markVideoProcessedWithCollectionState(
    video: VideoData,
    filtered: boolean,
    now?: Date,
  ): Promise<void> {
    return markVideoProcessedWithCollectionState(
      this.ensurePool(),
      video,
      filtered,
      now,
      {
        bootstrapPriority: config.minute.bootstrapPriority,
        bootstrapTtlHours: config.minute.bootstrapTtlHours,
        bootstrapLabelContentTypes:
          config.whitelist.minuteBootstrap.labelContentTypes,
        bootstrapLabelOrigin: config.whitelist.minuteBootstrap.labelOrigin,
        bootstrapLabelWriters: config.whitelist.minuteBootstrap.labelWriters,
        bootstrapTidV2Allowlist: config.whitelist.minuteBootstrap.tidV2,
        processedBackfillNewVideoAgeDays:
          config.minute.processedBackfillNewVideoAgeDays,
      },
    );
  }

  public async markVideosProcessedWithCollectionState(
    items: ReadonlyArray<ProcessedVideoBatchItem>,
    now?: Date,
  ): Promise<number> {
    return markVideosProcessedWithCollectionState(
      this.ensurePool(),
      items,
      now,
      {
        bootstrapPriority: config.minute.bootstrapPriority,
        bootstrapTtlHours: config.minute.bootstrapTtlHours,
        bootstrapLabelContentTypes:
          config.whitelist.minuteBootstrap.labelContentTypes,
        bootstrapLabelOrigin: config.whitelist.minuteBootstrap.labelOrigin,
        bootstrapLabelWriters: config.whitelist.minuteBootstrap.labelWriters,
        bootstrapTidV2Allowlist: config.whitelist.minuteBootstrap.tidV2,
        processedBackfillNewVideoAgeDays:
          config.minute.processedBackfillNewVideoAgeDays,
      },
    );
  }

  public async updateProcessedVideoMetadata(
    metadata: ReadonlyArray<ProcessedVideoMetadata>,
  ): Promise<number> {
    return updateProcessedVideoMetadata(this.ensurePool(), metadata);
  }

  public async getProcessedVideoMetadataUpperAid(): Promise<bigint | null> {
    return getProcessedVideoMetadataUpperAid(this.ensurePool());
  }

  public async getProcessedVideoMetadataCandidates(
    options: ProcessedVideoMetadataSweep,
  ): Promise<ProcessedVideoMetadataCandidate[]> {
    return getProcessedVideoMetadataCandidates(this.ensurePool(), options);
  }

  /**
   * Get processed videos
   */
  public async getProcessedVideos(
    limit?: number,
    where?: string,
  ): Promise<VideoData[]> {
    return getProcessedVideos(this.ensurePool(), limit, where);
  }

  /** Get recently stored passed videos that are missing from `video_static` */
  public async getUnexportedVideos(
    options: Parameters<typeof getUnexportedVideos>[1],
  ) {
    return getUnexportedVideos(this.ensurePool(), options);
  }

  /**
   * Get list of bvids only (lightweight, for batch processing)
   */
  public async getBvidList(query?: string | BvidListQuery): Promise<string[]> {
    return getBvidList(this.ensurePool(), query);
  }

  /**
   * Get change history for a video
   */
  public async getVideoHistory(
    bvid: string,
    limit?: number,
  ): Promise<VideoSnapshot[]> {
    return getVideoHistory(this.ensurePool(), bvid, limit);
  }

  // ===== Subtitle Operations =====

  public async selectNextSubtitleJob(): Promise<SubtitleJob | null> {
    return selectNextSubtitleJob(this.ensurePool());
  }

  public async updateSubtitleState(
    aid: bigint,
    state: SubtitleState,
  ): Promise<void> {
    return updateSubtitleState(this.ensurePool(), aid, state);
  }

  public async recordSubtitleFailure(
    aid: bigint,
    errorMessage: string,
  ): Promise<{ state: SubtitleState | null; failureCount: number }> {
    return recordSubtitleFailure(
      this.ensurePool(),
      aid,
      errorMessage,
      config.subtitle.maxRetries,
    );
  }

  public async upsertSubtitlesBatch(
    inputs: UpsertSubtitleInput[],
  ): Promise<UpsertSubtitleResult> {
    return upsertSubtitlesBatch(this.ensurePool(), inputs);
  }

  public async getSubtitlesByAid(aid: bigint): Promise<VideoSubtitleRow[]> {
    return getSubtitlesByAid(this.ensurePool(), aid);
  }

  public async getSubtitlesByCid(
    aid: bigint,
    cid: bigint,
  ): Promise<VideoSubtitleRow[]> {
    return getSubtitlesByCid(this.ensurePool(), aid, cid);
  }

  public async cidHasManualSubtitle(
    aid: bigint,
    cid: bigint,
  ): Promise<boolean> {
    return cidHasManualSubtitle(this.ensurePool(), aid, cid);
  }

  public async cidHasAiSubtitle(aid: bigint, cid: bigint): Promise<boolean> {
    return cidHasAiSubtitle(this.ensurePool(), aid, cid);
  }

  // ===== Dynamic Operations =====

  /**
   * Save a dynamic post and its content to the database.
   * For type=1 forwards, the resolved bvid also acts as a forward→bvid cache entry.
   */
  public async saveDynamic(data: DynamicData): Promise<void> {
    return saveDynamic(this.ensurePool(), data);
  }

  // ===== Forward Dynamics Operations =====

  /**
   * Get the resolved original video BVID for a forward dynamic.
   */
  public async getCachedForwardBvid(dynamicId: string): Promise<string | null> {
    return getCachedForwardBvid(this.ensurePool(), dynamicId);
  }

  // ===== User Operations =====

  /**
   * Check if a user exists in the database
   */
  public async hasUser(userId: bigint): Promise<boolean> {
    return hasUser(this.ensurePool(), userId);
  }

  /**
   * Add a discovered user
   */
  public async addDiscoveredUser(user: DiscoveredUserData): Promise<void> {
    return addDiscoveredUser(this.ensurePool(), user);
  }

  /**
   * Update user statistics
   */
  public async updateUserStats(
    userId: bigint,
    stats: UserStatsUpdate,
  ): Promise<void> {
    return updateUserStats(this.ensurePool(), userId, stats);
  }

  /**
   * Get top discovered users
   */
  public async getTopDiscoveredUsers(
    orderBy: "filter_pass_rate" | "fans",
    limit: number,
  ): Promise<UserData[]> {
    return getTopDiscoveredUsers(this.ensurePool(), orderBy, limit);
  }

  /**
   * Get profile change history for a user
   */
  public async getUserProfileHistory(
    userId: bigint,
    limit?: number,
  ): Promise<UserProfileSnapshot[]> {
    return getUserProfileHistory(this.ensurePool(), userId, limit);
  }

  /**
   * Sync followed_by and is_following for a specific crawler UID.
   */
  public async syncFollowingStatus(
    crawlerUid: string,
    followingIds: Set<string>,
  ): Promise<void> {
    return syncFollowingStatus(this.ensurePool(), crawlerUid, followingIds);
  }

  // ===== Stats Operations =====

  /**
   * Get database statistics
   */
  public async getStats(): Promise<DatabaseStats> {
    return getStats(this.ensurePool());
  }

  public async getDailyRefreshCoverage(date: string) {
    return getDailyRefreshCoverage(this.ensurePool(), date);
  }

  // ===== Adaptive Minute Operations =====

  public async getDailyCollectionCandidates(options?: {
    includeWeeklyOnly?: boolean;
    now?: Date;
    businessTimezone?: string;
    limit?: number;
  }): Promise<DailyCollectionCandidate[]> {
    return getDailyCollectionCandidates(this.ensurePool(), options);
  }

  public async refreshVideoCollectionStateFromDaily(
    aids?: bigint[],
    now?: Date,
  ): Promise<number> {
    return refreshVideoCollectionStateFromDaily(this.ensurePool(), aids, now, {
      targetDeltaPerSample: config.minute.targetDeltaPerSample,
      targetDeltaLower: config.minute.targetDeltaLower,
      targetDeltaUpper: config.minute.targetDeltaUpper,
      minPositivePriority: config.minute.minPositivePriority,
      maxPositivePriority: config.minute.maxPositivePriority,
      businessTimezone: config.minute.collectionBusinessTimezone,
    });
  }

  // ===== Queue-free minute collection =====

  public async getNextMinuteDueAt(now?: Date): Promise<Date | null> {
    return getNextMinuteDueAt(this.ensurePool(), now);
  }

  public async selectDueMinuteVideos(
    limit?: number,
    now?: Date,
  ): Promise<
    {
      aid: bigint;
      lastView: bigint | null;
      nearGate: boolean;
      dueAt: Date;
      watchLaterManagedAccountIds: bigint[];
    }[]
  > {
    return selectDueMinuteVideos(this.ensurePool(), limit, now);
  }

  public async advanceSuppressedMinuteSamples(
    samples: Pick<PersistableVideoMinuteSample, "aid" | "time" | "view">[],
  ): Promise<number> {
    return advanceSuppressedMinuteSamples(this.ensurePool(), samples);
  }

  public async advanceFailedMinuteVideos(
    aids: bigint[],
    attemptStartedAt: Date,
    now?: Date,
  ): Promise<number> {
    return advanceFailedMinuteVideos(
      this.ensurePool(),
      aids,
      attemptStartedAt,
      now,
    );
  }

  public async insertVideoMinuteSamples(
    samples: VideoMinuteSample[],
  ): Promise<number> {
    return insertVideoMinuteSamples(this.ensurePool(), samples);
  }

  public async insertVideoMinuteSamplesWithGateCrossings(
    samples: VideoMinuteSample[],
  ): Promise<VideoMinuteInsertResult> {
    return insertVideoMinuteSamplesWithGateCrossings(
      this.ensurePool(),
      samples,
    );
  }

  public async getEarlyMinuteSampleBaselines(
    aids: bigint[],
  ): Promise<Map<bigint, EarlyMinuteSampleBaseline>> {
    return getEarlyMinuteSampleBaselines(this.ensurePool(), aids);
  }

  public async getLatestVideoMinuteSamples(
    aids: bigint[],
  ): Promise<Map<bigint, PersistableVideoMinuteSample>> {
    return getLatestVideoMinuteSamples(this.ensurePool(), aids);
  }

  // ===== Watch-later Operations =====

  public async getDesiredWatchLaterSet(
    targetCount: number,
    listedAids: readonly bigint[],
  ): Promise<bigint[]> {
    return getDesiredWatchLaterSet(this.ensurePool(), targetCount, listedAids);
  }

  public async syncWatchLaterSnapshot(
    accountId: bigint,
    aids: bigint[],
    pidV2Metadata: ReadonlyArray<{ aid: bigint; pidV2: number }>,
  ): Promise<number> {
    return syncWatchLaterSnapshot(
      this.ensurePool(),
      accountId,
      aids,
      pidV2Metadata,
    );
  }

  // ===== Connection Management =====

  /**
   * Close the database connection pool
   */
  public async close(): Promise<void> {
    if (this.poolMetricsTimer) {
      clearInterval(this.poolMetricsTimer);
      this.poolMetricsTimer = null;
    }
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
    logger.info("Database connection pool closed");
  }

  /**
   * Get the connection pool (for advanced usage)
   */
  public getPool(): Pool {
    return this.ensurePool();
  }
}
