import type { AxiosInstance } from "axios";
import type { CookieJar } from "tough-cookie";
import {
  dynamicDetailClient,
  isAccountAuthError,
  isTransportFailureError,
  missingResourceReason,
  type RequestConfig,
} from "../api/client";
import { fetchVideoFullDetail, videoExists } from "../api/video";
import { config } from "../config";
import type { VideoIdentity } from "../database";
import { Database } from "../database";
import type {
  BiliDynamicCard,
  BiliVideoDetailDataForProcessing,
  RecommendedVideo,
  VideoData,
} from "../types";
import type { BiliDynamicItem } from "../types/bilibili/dynamic";
import type { DynamicData } from "../types/models/database";
import { sharedApiRateLimiter } from "../utils/apiRateLimiter";
import { filterVideo } from "../utils/filter";
import { logger } from "../utils/logger";
import type { RateLimiter } from "../utils/rateLimiter";
import { isDatabaseFailure, retryTransient } from "../utils/retry";
import { toDynamicCard } from "./dynamicCard";

interface VideoProcessingOptions {
  pidV2?: number;
  cover43?: string;
  enrichRelatedMetadata?: boolean;
  processRelated?: boolean;
  skipCacheCheck?: boolean;
}

export interface RelatedVideoWorkItem {
  dynamic: BiliDynamicCard;
  pidV2?: number;
  cover43?: string;
}

const MAX_POSTGRES_INTEGER = 2_147_483_647;

/**
 * Forwards whose original content bilibili reports as deleted (HTTP 500 with
 * `MISS_*_DATA`). The detail call can never succeed, so remember the IDs for
 * the lifetime of the process and skip them on later polls.
 */
const unresolvableForwards = new Set<string>();

/**
 * Codes with which bilibili refuses the login sent with a forward lookup:
 * not logged in, cookie expired, risk control.
 */
const FORWARD_LOOKUP_REFUSED_CODES = [-101, 4100000, -352];
/** Address whose cookies the lookup sends; the proxy forwards them as is. */
const FORWARD_LOOKUP_COOKIE_URL =
  "https://api.bilibili.com/x/polymer/web-dynamic/v1/detail";
/** First pause of forward lookups after bilibili refuses one. */
const FORWARD_LOOKUP_FIRST_PAUSE_MS = 4 * 3600 * 1000;
/** Pause after each further refusal until a lookup succeeds again. */
const FORWARD_LOOKUP_REPEAT_PAUSE_MS = 24 * 3600 * 1000;

/**
 * Forward lookups are paused for the whole process after a refusal, whichever
 * account sent it; trackers keep running and leave those forwards unresolved.
 */
const forwardLookupPause = { until: 0, refusals: 0 };

function validPidV2(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_POSTGRES_INTEGER
  );
}

function compareTagNames(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function parseTagSnapshot(value: unknown): {
  names: string[];
  tags: Array<{ tagId: bigint; tagName: string }>;
} | null {
  if (!Array.isArray(value)) return null;
  const retainedTags: Array<{ tagId?: number; tagName: string }> = [];
  const tagsById = new Map<bigint, string>();
  let hasUsableItem = value.length === 0;
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const tagType = "tag_type" in item ? item.tag_type : undefined;
    if (tagType !== undefined && typeof tagType !== "string") continue;
    const tagName = "tag_name" in item ? item.tag_name : undefined;
    if (typeof tagName !== "string") continue;
    hasUsableItem = true;
    if (
      tagType !== undefined &&
      tagType !== "old_channel" &&
      tagType !== "topic"
    ) {
      continue;
    }
    const tagId = "tag_id" in item ? item.tag_id : undefined;
    const hasValidTagId =
      typeof tagId === "number" && Number.isSafeInteger(tagId) && tagId > 0;
    retainedTags.push({
      tagName,
      ...(hasValidTagId ? { tagId } : {}),
    });
  }

  retainedTags.sort((left, right) => {
    if (left.tagId !== undefined && right.tagId !== undefined) {
      return (
        left.tagId - right.tagId || compareTagNames(left.tagName, right.tagName)
      );
    }
    if (left.tagId !== undefined) return -1;
    if (right.tagId !== undefined) return 1;
    return compareTagNames(left.tagName, right.tagName);
  });

  if (!hasUsableItem) return null;

  for (const tag of retainedTags) {
    if (tag.tagId === undefined) continue;
    const tagId = BigInt(tag.tagId);
    if (!tagsById.has(tagId)) tagsById.set(tagId, tag.tagName);
  }

  return {
    names: retainedTags.map(({ tagName }) => tagName),
    tags: [...tagsById].map(([tagId, tagName]) => ({ tagId, tagName })),
  };
}

/** Songs that bilibili matched to the audio, from its `发现《…》` tags. */
function parseMatchedSongs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) =>
    typeof item === "object" &&
    item !== null &&
    "tag_type" in item &&
    item.tag_type === "bgm" &&
    "tag_name" in item &&
    typeof item.tag_name === "string"
      ? [item.tag_name.replace(/^发现《/u, "").replace(/》+$/u, "")]
      : [],
  );
}

export class DetailsService {
  private rateLimiter: RateLimiter;
  private db: Database;
  private webInterfaceClient?: AxiosInstance;
  private lookupCookieJar?: CookieJar | null;

  constructor(
    options: {
      webInterfaceClient?: AxiosInstance;
      /** Logged-in account whose current cookies forward lookups send. */
      lookupCookieJar?: CookieJar | null;
    } = {},
  ) {
    this.db = Database.getInstance();
    this.rateLimiter = sharedApiRateLimiter;
    this.webInterfaceClient = options.webInterfaceClient;
    this.lookupCookieJar = options.lookupCookieJar;
  }

  /**
   * Process a single dynamic card to extract video data.
   * For forward dynamics (type=1), also stores the forwarder as a discovered user.
   */
  async processVideo(
    dynamic: BiliDynamicCard,
    options: boolean | VideoProcessingOptions = {},
  ): Promise<{
    video: VideoData | null;
    relatedVideos: RelatedVideoWorkItem[];
    failed?: boolean;
    /** The failure was a request that never got an answer, not a verdict on the video. */
    transportFailure?: boolean;
    /** The database failed, so the video may well be stored later. */
    databaseFailure?: boolean;
  }> {
    const processingOptions =
      typeof options === "boolean" ? { processRelated: options } : options;
    try {
      return await retryTransient(
        async () => {
          let bvid = dynamic.desc.bvid;
          if (dynamic.desc.type === 1) {
            // Forward type: save the forwarder, then process the original video.
            // Dynamic content is saved inside resolveForward once the bvid is known.
            await this.storeForwarder(dynamic);
            bvid = await this.resolveForward(dynamic);
            if (!bvid) {
              return { video: null, relatedVideos: [] };
            }
          }

          return await this.processVideoById(bvid, {
            ...processingOptions,
            // The retry loop below already covers this attempt.
            retryOnTransient: false,
          });
        },
        config.application.apiRetryTimes,
        config.application.apiWaitTime,
        `dynamic ${dynamic.desc.bvid || dynamic.desc.dynamic_id}`,
      );
    } catch (error) {
      if (isAccountAuthError(error)) {
        throw error;
      }
      const label =
        dynamic.desc.bvid ||
        String(dynamic.desc.rid ?? dynamic.desc.dynamic_id);
      logger.error(`Error processing video ${label}:`, error);
      const transportFailure = isTransportFailureError(error);
      return {
        video: null,
        relatedVideos: [],
        failed: true,
        transportFailure,
        databaseFailure: !transportFailure && isDatabaseFailure(error),
      };
    }
  }

  /**
   * Process a video by its ID (BVID or AID).
   * @param id Video ID (BVID string or AID number)
   * @param options Processing options
   * @param options.processRelated Whether to process related videos (default: true)
   * @param options.skipCacheCheck Whether to skip cache check for repair scenarios (default: false)
   */
  async processVideoById(
    id: string | number,
    options: {
      processRelated?: boolean;
      storeOwner?: boolean;
      skipCacheCheck?: boolean;
      pidV2?: number;
      cover43?: string;
      enrichRelatedMetadata?: boolean;
      /** Disable the outer retry loop when the caller already retries. */
      retryOnTransient?: boolean;
    } = {},
  ): Promise<{
    video: VideoData | null;
    relatedVideos: RelatedVideoWorkItem[];
  }> {
    const {
      processRelated = true,
      storeOwner = true,
      enrichRelatedMetadata = true,
      pidV2,
      cover43,
      skipCacheCheck = false,
      retryOnTransient = true,
    } = options;

    const identity = this.toVideoIdentity(id);
    let bvid: string | undefined;
    let aid: number | undefined;

    // Determine ID type
    if (typeof id === "number" || typeof id === "bigint") {
      aid = Number(id);
    } else if (id.startsWith("BV")) {
      bvid = id;
    } else if (id.toLowerCase().startsWith("av")) {
      aid = parseInt(id.substring(2), 10);
    } else if (!Number.isNaN(Number(id))) {
      aid = Number(id);
    } else {
      bvid = id;
    }

    // 2. Check cache (using BVID or AID) - skip if in repair mode.
    // Runs once rather than per attempt: a retried pipeline must not mistake the
    // video it just persisted for one that was processed before this call.
    const checkId = bvid || aid;
    if (!skipCacheCheck && checkId) {
      const exists = await this.db.hasProcessedVideoById(checkId);
      if (exists) {
        logger.debug(`Video ${checkId} already processed, skipping.`);
        return { video: null, relatedVideos: [] };
      }
    }

    let attemptNumber = 0;
    const attempt = async (): Promise<{
      video: VideoData | null;
      relatedVideos: RelatedVideoWorkItem[];
    }> => {
      attemptNumber++;
      try {
        // 3. Fetch details (with concurrency limiting)
        const release = await this.rateLimiter.acquire();
        let detailData: BiliVideoDetailDataForProcessing;
        try {
          detailData = await this.fetchVideoDetails(bvid || aid || 0);
        } finally {
          release();
        }

        const { videoData, relatedVideos } =
          await this.processVideoDetailResponse(detailData, { storeOwner });

        if (validPidV2(pidV2)) {
          videoData.pid_v2 = pidV2;
        }
        if (typeof cover43 === "string" && cover43.length > 0) {
          videoData.cover43 = cover43;
        }

        // Re-check cache using the true BVID from response (useful if we started with AID)
        if (attemptNumber === 1 && !bvid && videoData.bvid) {
          const exists = await this.db.hasProcessedVideo(videoData.bvid);
          if (exists) {
            logger.debug(
              `Video ${videoData.bvid} (from aid ${aid}) already processed, skipping.`,
            );
            return { video: null, relatedVideos: [] };
          }
        }

        return await this.processResolvedVideoData(videoData, relatedVideos, {
          enrichRelatedMetadata,
          processRelated,
        });
      } catch (error) {
        if (isAccountAuthError(error)) {
          throw error;
        }
        return await this.handleVideoProcessingError(identity, error);
      }
    };

    if (!retryOnTransient) return attempt();
    return retryTransient(
      attempt,
      config.application.apiRetryTimes,
      config.application.apiWaitTime,
      `video ${this.videoIdentityLabel(identity)}`,
    );
  }

  /**
   * Store the user who forwarded a dynamic (type=1).
   * The forwarder is someone we follow — their info comes from dynamic.desc.
   */
  private async storeForwarder(dynamic: BiliDynamicCard): Promise<void> {
    const uid = dynamic.desc.uid;
    const profile = dynamic.desc.user_profile?.info;
    if (!uid || !profile) return;

    await this.storeUser({
      mid: uid,
      name: profile.uname,
      face: profile.face,
      fans: 0,
    });
  }

  private async resolveForward(dynamic: BiliDynamicCard): Promise<string> {
    const dynamicId = dynamic.desc.dynamic_id_str;

    const cachedBvid = await this.db.getCachedForwardBvid(dynamicId);
    if (cachedBvid) {
      return cachedBvid;
    }

    // Polymer embeds the original, including nested forwards, in the feed.
    let bvid = dynamic.desc.bvid || dynamic.desc.origin?.bvid;
    if (!bvid) {
      const originalType = Number(
        dynamic.desc.orig_type || dynamic.desc.origin?.type || 0,
      );
      if (originalType && originalType !== 1 && originalType !== 8) return "";

      const originalId =
        dynamic.desc.orig_dy_id_str || dynamic.desc.origin?.dynamic_id_str;
      const requestId =
        originalId && originalId !== "0" ? originalId : dynamicId;

      // Content that bilibili reports as gone never comes back; skip the
      // detail call instead of failing it on every poll.
      if (unresolvableForwards.has(dynamicId)) return "";

      if (forwardLookupPause.until > Date.now()) {
        logger.warn(
          `Forward lookups are paused until ${new Date(forwardLookupPause.until).toISOString()}; leaving forward ${dynamicId} unresolved.`,
        );
        return "";
      }

      let payload: {
        code: number;
        message?: string;
        data?: { item?: BiliDynamicItem };
      };
      try {
        const requestConfig = {
          params: { id: requestId },
          headers: this.lookupCookieJar
            ? {
                Cookie: this.lookupCookieJar.getCookieStringSync(
                  FORWARD_LOOKUP_COOKIE_URL,
                ),
              }
            : {},
        } as RequestConfig;
        requestConfig.metadata = {
          expectedApiCodes: FORWARD_LOOKUP_REFUSED_CODES,
        };
        const response = await dynamicDetailClient.get<typeof payload>(
          "/detail",
          requestConfig,
        );
        payload = response.data;
      } catch (error) {
        const missing = missingResourceReason(error);
        if (missing) {
          this.markForwardUnresolvable(dynamic, missing);
          return "";
        }
        const code = (error as { code?: unknown } | null)?.code;
        if (
          typeof code === "number" &&
          FORWARD_LOOKUP_REFUSED_CODES.includes(code)
        ) {
          this.pauseForwardLookups(dynamicId, code);
          return "";
        }
        throw error;
      }
      forwardLookupPause.refusals = 0;

      if (payload.code !== 0) {
        const missing = missingResourceReason({ message: payload.message });
        if (missing) {
          this.markForwardUnresolvable(dynamic, missing);
          return "";
        }
        logger.warn(
          `Dynamic ${requestId} detail returned code ${payload.code}; leaving forward unresolved.`,
        );
        return "";
      }

      const item = payload.data?.item;
      bvid = item ? toDynamicCard(item)?.desc.bvid : undefined;
    }
    if (bvid) {
      await this.saveDynamic(dynamic, bvid);
      return bvid;
    }

    return "";
  }

  /**
   * Pause forward lookups after bilibili refused one: 4 h the first time, then
   * 24 h per further refusal until a lookup succeeds. Lookups already in flight
   * when the pause starts do not extend it.
   */
  private pauseForwardLookups(dynamicId: string, code: number) {
    if (forwardLookupPause.until > Date.now()) {
      logger.warn(
        `Forward lookup for ${dynamicId} refused with code ${code} while lookups are paused until ${new Date(forwardLookupPause.until).toISOString()}; leaving it unresolved.`,
      );
      return;
    }
    const pauseMs =
      forwardLookupPause.refusals === 0
        ? FORWARD_LOOKUP_FIRST_PAUSE_MS
        : FORWARD_LOOKUP_REPEAT_PAUSE_MS;
    forwardLookupPause.refusals++;
    forwardLookupPause.until = Date.now() + pauseMs;
    logger.warn(
      `Forward lookup for ${dynamicId} refused with code ${code}; pausing forward lookups for ` +
        `${pauseMs / 3600_000}h until ${new Date(forwardLookupPause.until).toISOString()}. Trackers keep running.`,
    );
  }

  /**
   * Remember that a forward's original content is gone for good, so the detail
   * request is not repeated on every poll.
   */
  private markForwardUnresolvable(dynamic: BiliDynamicCard, reason: string) {
    const dynamicId = dynamic.desc.dynamic_id_str;
    unresolvableForwards.add(dynamicId);
    logger.warn(
      `Dynamic ${dynamicId} references missing content (${reason}); skipping further lookups.`,
    );
  }

  async processVideoDetailResponse(
    detailData: BiliVideoDetailDataForProcessing,
    options: {
      storeOwner?: boolean;
    } = {},
  ): Promise<{
    videoData: VideoData;
    relatedVideos: RecommendedVideo[];
  }> {
    const { storeOwner = true } = options;
    const view = detailData.View;
    const relatedVideos = detailData.Related || [];

    const tagSnapshot = parseTagSnapshot(detailData.Tags);
    const tagNames = tagSnapshot?.names ?? [];

    const videoData: VideoData = {
      aid: view.aid,
      bvid: view.bvid,
      user_id: view.owner.mid,
      staff: view.staff?.map((s) => BigInt(s.mid)),
      type_id: view.tid,
      tid_v2: view.tid_v2,
      title: view.title,
      description: view.desc,
      dynamic: view.dynamic || undefined,
      pic: view.pic,
      tag: tagNames.join(";"),
      tag_new: tagSnapshot ? tagNames : undefined,
      tagSnapshot: tagSnapshot?.tags,
      participle: detailData.participle,
      matchedSongs: parseMatchedSongs(detailData.Tags),
      pubdate: view.pubdate,
      ctime: view.ctime,
      is_deleted: false,
      copyright: view.copyright,
      mission_id: Number.isSafeInteger(view.mission_id)
        ? BigInt(view.mission_id as number)
        : undefined,
      extras: {
        duration: view.duration,
        videos: view.videos,
        state: view.state,
        cid: view.cid,
        ugc_season_id: view.ugc_season?.id,
        dimension: view.dimension,
        rights: view.rights,
        argue_info: view.argue_info,
        honor_reply: view.honor_reply,
      },
    };

    if (storeOwner) {
      // Store the video owner (may or may not be someone we follow directly)
      const cardInfo = detailData.Card.card;
      await this.storeUser({
        mid: cardInfo.mid,
        name: cardInfo.name,
        face: cardInfo.face,
        fans: cardInfo.fans,
        sign: cardInfo.sign || undefined,
        level: cardInfo.level_info?.current_level,
        officialRole: cardInfo.Official?.type,
        officialTitle: cardInfo.Official?.title || undefined,
      });
    }

    return { videoData, relatedVideos };
  }

  async processFetchedVideoDetail(
    id: string | number,
    detailData: BiliVideoDetailDataForProcessing,
    options: {
      cover43?: string;
      enrichRelatedMetadata?: boolean;
      pidV2?: number;
      processRelated?: boolean;
      storeOwner?: boolean;
    } = {},
  ): Promise<{
    video: VideoData | null;
    relatedVideos: RelatedVideoWorkItem[];
  }> {
    const {
      processRelated = true,
      storeOwner = true,
      enrichRelatedMetadata = true,
      pidV2,
      cover43,
    } = options;

    try {
      const { videoData, relatedVideos } =
        await this.processVideoDetailResponse(detailData, { storeOwner });

      if (validPidV2(pidV2)) {
        videoData.pid_v2 = pidV2;
      }
      if (typeof cover43 === "string" && cover43.length > 0) {
        videoData.cover43 = cover43;
      }

      return await this.processResolvedVideoData(videoData, relatedVideos, {
        enrichRelatedMetadata,
        processRelated,
      });
    } catch (error) {
      return await this.handleVideoProcessingError(
        this.toVideoIdentity(id),
        error,
      );
    }
  }

  async processVideoApiCode(
    id: string | number,
    code: number,
    message: string,
  ): Promise<{ video: null; relatedVideos: [] }> {
    const identity = this.toVideoIdentity(id);
    if (code === 404 || code === -404) {
      return await this.handleVideoProcessingError(
        identity,
        new Error(`VIDEO_DELETED:${id}`),
      );
    }

    if ([62002, 62004, 62012].includes(code)) {
      return await this.handleVideoProcessingError(
        identity,
        new Error(`VIDEO_UNAVAILABLE:${id}:${code}:${message}`),
      );
    }

    throw new Error(`API Error: code ${code} (${message})`);
  }

  private async processResolvedVideoData(
    videoData: VideoData,
    relatedVideos: RecommendedVideo[],
    options: {
      enrichRelatedMetadata?: boolean;
      processRelated: boolean;
    },
  ): Promise<{
    video: VideoData | null;
    relatedVideos: RelatedVideoWorkItem[];
  }> {
    const filtered = await filterVideo(videoData);

    if (options.enrichRelatedMetadata !== false) {
      await this.enrichRelatedVideoMetadata(relatedVideos);
    }

    await this.db.markVideoProcessedWithCollectionState(
      videoData,
      filtered !== null,
    );

    if (!filtered) {
      return { video: null, relatedVideos: [] };
    }

    const relatedDynamics = options.processRelated
      ? this.convertRelatedToDynamics(relatedVideos)
      : [];

    return { video: filtered, relatedVideos: relatedDynamics };
  }

  async enrichRelatedVideoMetadata(
    relatedVideos: RecommendedVideo[],
  ): Promise<number> {
    await this.db.upsertPidV2Names(
      relatedVideos.flatMap((video) => {
        const name =
          typeof video.pid_name_v2 === "string" ? video.pid_name_v2.trim() : "";
        return validPidV2(video.pid_v2) && name.length > 0
          ? [{ pidV2: video.pid_v2, name }]
          : [];
      }),
    );
    const metadata = relatedVideos.flatMap((video) => {
      const pidV2 = validPidV2(video.pid_v2) ? video.pid_v2 : undefined;
      const cover43 =
        typeof video.cover43 === "string" && video.cover43.length > 0
          ? video.cover43
          : undefined;
      return pidV2 !== undefined || cover43 !== undefined
        ? [{ aid: BigInt(video.aid), pidV2, cover43 }]
        : [];
    });
    return this.db.updateProcessedVideoMetadata(metadata);
  }

  private async handleVideoProcessingError(
    identity: VideoIdentity,
    error: unknown,
  ): Promise<{ video: null; relatedVideos: [] }> {
    if (error instanceof Error && error.message.startsWith("VIDEO_DELETED:")) {
      await this.handleNotFound(identity);
      return { video: null, relatedVideos: [] };
    }

    if (
      error instanceof Error &&
      error.message.startsWith("VIDEO_UNAVAILABLE:")
    ) {
      const parts = error.message.split(":");
      const apiCode = Number(parts[2]);
      const apiMessage = parts.slice(3).join(":") || "";
      logger.debug(
        `Video ${this.videoIdentityLabel(identity)} unavailable (code ${apiCode}: ${apiMessage}), marking as deleted`,
      );
      await this.db.markVideoDeleted(identity, {
        api_code: apiCode,
        api_message: apiMessage,
      });
      return { video: null, relatedVideos: [] };
    }

    throw error;
  }

  /**
   * A 404 also answers videos hidden from logged-out viewers, so the video is
   * marked deleted only when its page list is gone too. One that exists loses
   * an earlier mark.
   */
  private async handleNotFound(identity: VideoIdentity): Promise<void> {
    const label = this.videoIdentityLabel(identity);
    let exists: boolean | undefined;
    const release = await this.rateLimiter.acquire();
    try {
      exists = await videoExists(
        identity.type === "aid" ? { aid: label } : { bvid: label },
      );
    } finally {
      release();
    }

    if (exists === undefined) {
      logger.warn(
        `Video ${label} answered 404 and its page list gave no answer; not marked`,
      );
      return;
    }
    if (!exists) {
      logger.debug(`Video ${label} has been deleted, marking as processed`);
      await this.db.markVideoDeleted(identity);
      return;
    }
    const marked = await this.db.getMarkedVideo(identity);
    if (!marked) return;
    const passes = marked.title !== "" && (await filterVideo(marked)) !== null;
    await this.db.unmarkVideo(marked, passes);
    logger.info(
      `Video ${label} exists but is hidden from logged-out viewers; removed its deleted mark (${passes ? "passes" : "rejected by"} the rules)`,
    );
  }

  private toVideoIdentity(id: string | number): VideoIdentity {
    if (typeof id === "number") {
      return { type: "aid", aid: BigInt(id) };
    }
    if (id.startsWith("BV")) {
      return { type: "bvid", bvid: id };
    }
    if (id.toLowerCase().startsWith("av")) {
      return { type: "aid", aid: BigInt(id.substring(2)) };
    }
    if (!Number.isNaN(Number(id))) {
      return { type: "aid", aid: BigInt(id) };
    }
    return { type: "bvid", bvid: id };
  }

  private videoIdentityLabel(identity: VideoIdentity): string {
    return identity.type === "aid" ? identity.aid.toString() : identity.bvid;
  }

  private async fetchVideoDetails(
    id: string | number,
  ): Promise<BiliVideoDetailDataForProcessing> {
    const params = typeof id === "number" ? { aid: id } : { bvid: id };

    const fullDetail = await fetchVideoFullDetail(
      params,
      this.webInterfaceClient,
    );

    if (!fullDetail) {
      throw new Error(`VIDEO_DELETED:${id}`);
    }

    return fullDetail.data;
  }

  /**
   * Store a user in discovered_users if not already known.
   * is_following / followed_by are managed by syncFollowingStatus, not here.
   */
  private async storeUser(owner: {
    mid: bigint | string;
    name: string;
    face: string;
    fans: number;
    sign?: string;
    level?: number;
    officialRole?: number;
    officialTitle?: string;
  }) {
    const mid = BigInt(owner.mid);
    try {
      await this.db.addDiscoveredUser({
        userId: mid,
        userName: owner.name,
        face: owner.face,
        fans: owner.fans,
        sign: owner.sign,
        level: owner.level,
        officialRole: owner.officialRole,
        officialTitle: owner.officialTitle,
      });
    } catch (e) {
      logger.error(`Failed to store user ${owner.mid}`, e);
    }
  }

  /**
   * Parse a BiliDynamicCard and save its content to the dynamics table.
   * For type=1 (forward), pass `resolvedBvid` once it has been resolved from the original
   * so that the entry also acts as a forward→bvid cache.
   *
   * Returns false when the database failed, so that a later attempt can still
   * save the post; with `resolvedBvid` that failure is thrown instead, to fail
   * the forward being processed. A post that can never be saved is only logged.
   */
  async saveDynamic(
    dynamic: BiliDynamicCard,
    resolvedBvid?: string,
  ): Promise<boolean> {
    try {
      let card: Record<string, unknown> | undefined;

      try {
        card = JSON.parse(dynamic.card) as Record<string, unknown>;
      } catch {
        // card is not valid JSON; skip extraction
      }

      let textContent: string | undefined;
      let title: string | undefined;
      let forwardText: string | undefined;
      let images:
        | Array<{ img_src: string; img_width?: number; img_height?: number }>
        | undefined;

      if (card) {
        const item = card.item as Record<string, unknown> | undefined;
        switch (dynamic.desc.type) {
          case 8: // Video post — caption text lives in card.dynamic
            textContent = (card.dynamic as string | undefined) || undefined;
            break;
          case 1: // Forward — text written by the forwarder
            forwardText = (item?.content as string | undefined) || undefined;
            break;
          case 2: // Image post
            textContent =
              (item?.description as string | undefined) || undefined;
            images =
              (item?.pictures as
                | Array<{
                    img_src: string;
                    img_width?: number;
                    img_height?: number;
                  }>
                | undefined) || undefined;
            break;
          case 4: // Text-only post
            textContent = (item?.content as string | undefined) || undefined;
            break;
          case 64: {
            // Article post
            title = (card.title as string | undefined) || undefined;
            textContent = (card.summary as string | undefined) || undefined;
            const rawImageUrls = card.image_urls as string[] | undefined;
            if (rawImageUrls?.length) {
              images = rawImageUrls.map((src) => ({ img_src: src }));
            }
            break;
          }
        }
      }

      const bvid =
        resolvedBvid ||
        (dynamic.desc.bvid ? dynamic.desc.bvid : undefined) ||
        (dynamic.desc.origin?.bvid ? dynamic.desc.origin.bvid : undefined);

      const origDyIdStr = dynamic.desc.orig_dy_id_str;
      const origDyId =
        origDyIdStr && origDyIdStr !== "0" ? BigInt(origDyIdStr) : undefined;

      const origType = dynamic.desc.orig_type
        ? Number(dynamic.desc.orig_type)
        : undefined;

      const data: DynamicData = {
        dynamicId: BigInt(dynamic.desc.dynamic_id_str),
        userId: dynamic.desc.uid,
        type: dynamic.desc.type,
        timestamp: dynamic.desc.timestamp,
        bvid,
        origDynamicId: origDyId,
        origType,
        textContent,
        title,
        forwardText,
        images,
      };

      await this.db.saveDynamic(data);
    } catch (error) {
      logger.error(`Failed to save dynamic ${dynamic.desc.dynamic_id}:`, error);
      if (isDatabaseFailure(error)) {
        if (resolvedBvid) throw error;
        return false;
      }
    }
    return true;
  }

  private convertRelatedToDynamics(
    relatedVideos: RecommendedVideo[],
  ): RelatedVideoWorkItem[] {
    return relatedVideos.map((video) => ({
      dynamic: {
        desc: {
          bvid: video.bvid,
          dynamic_id: 0,
          type: 8,
          timestamp: video.pubdate,
          user_profile: {
            info: {
              uid: video.owner.mid,
              uname: video.owner.name,
              face: video.owner.face,
            },
          },
          uid: video.owner.mid,
          rid: BigInt(video.aid),
          view: video.stat.view,
          repost: 0,
          comment: 0,
          like: 0,
          is_liked: 0,
          acl: 0,
          status: 1,
        },
        card: JSON.stringify({
          aid: video.aid,
          owner: video.owner,
          pic: video.pic,
          title: video.title,
          stat: video.stat,
        }),
      } as unknown as BiliDynamicCard,
      ...(validPidV2(video.pid_v2) ? { pidV2: video.pid_v2 } : {}),
      ...(typeof video.cover43 === "string" && video.cover43.length > 0
        ? { cover43: video.cover43 }
        : {}),
    }));
  }
}
