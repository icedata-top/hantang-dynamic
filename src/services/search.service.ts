import {
  SEARCH_PAGE_SIZE,
  SearchRefusedError,
  type SearchVideo,
  searchNewestVideos,
} from "../api/search";
import { fetchVideoFullDetail } from "../api/video";
import { config } from "../config";
import { Database } from "../database";
import { videosProcessedTotal } from "../metrics/registry";
import type { VideoData } from "../types";
import { sharedApiRateLimiter } from "../utils/apiRateLimiter";
import { exportData } from "../utils/exporter/exporter";
import { filterVideo } from "../utils/filter";
import { logger } from "../utils/logger";
import { notifyNewVideos } from "../utils/notifier/notifier";
import { DetailsService } from "./details.service";

/** Only videos published this recently are taken from the search. */
const LOOKBACK_SECONDS = 86400;
/** Bilibili serves at most 1000 results for one keyword. */
const MAX_PAGES = 20;

/**
 * Finds newly published videos by keyword search, ahead of the accounts' feeds
 * and recommendations, so that their sampling starts within minutes.
 *
 * Only videos that pass the content rules are stored. A stored rejection would
 * lock a video out of sampling even when another writer lists it, so the search
 * remembers rejections itself and leaves those videos as they were.
 */
export class VideoSearch {
  /** Publish time of each video the rules turned down, by AID. */
  private rejected = new Map<number, number>();
  /** Keywords whose whole lookback has been walked without a failure. */
  private caughtUp = new Set<string>();
  private stopped = false;

  constructor(private readonly details = new DetailsService()) {}

  stop(): void {
    this.stopped = true;
  }

  /**
   * Search every keyword once. Each is paged, newest first, until a page holds
   * nothing unseen, or over the whole lookback until that once succeeded.
   */
  async runRound(): Promise<void> {
    const cutoff = Date.now() / 1000 - LOOKBACK_SECONDS;
    for (const [aid, pubdate] of this.rejected) {
      if (pubdate < cutoff) this.rejected.delete(aid);
    }
    let found = 0;
    let added = 0;
    try {
      for (const keyword of config.search.keywords) {
        if (this.stopped) return;
        try {
          const result = await this.searchKeyword(keyword, cutoff);
          found += result.found;
          added += result.added;
        } catch (error) {
          if (error instanceof SearchRefusedError) throw error;
          logger.warn(`Search for ${keyword} failed:`, error);
        }
      }
    } catch (error) {
      if (!(error instanceof SearchRefusedError)) throw error;
      logger.warn(`${error.message}; leaving the rest to the next round`);
    }
    logger.info(`Search round: ${found} unseen videos, ${added} added`);
  }

  private async searchKeyword(
    keyword: string,
    cutoff: number,
  ): Promise<{ found: number; added: number }> {
    // Off the list until this walk ends without a failure.
    const walkAll = !this.caughtUp.delete(keyword);
    let found = 0;
    let added = 0;
    let failed = false;
    for (let page = 1; page <= MAX_PAGES && !this.stopped; page++) {
      const videos = await searchNewestVideos(keyword, page);
      if (!videos) {
        logger.warn(`Search for ${keyword} gave no usable page ${page}`);
        failed = true;
        break;
      }
      const recent = videos.filter((video) => video.pubdate >= cutoff);
      const unseen = await this.unseen(recent);
      const results = await Promise.all(
        unseen.map((video) => this.admit(video, keyword)),
      );
      found += unseen.length;
      failed ||= results.includes("failed");
      const passed = results.filter(
        (result): result is VideoData => typeof result === "object",
      );
      if (passed.length > 0) {
        added += passed.length;
        videosProcessedTotal.inc({ uid: "search" }, passed.length);
        await exportData(passed);
        await notifyNewVideos(passed);
      }
      if (
        videos.length < SEARCH_PAGE_SIZE ||
        recent.length < videos.length ||
        (!walkAll && unseen.length === 0)
      )
        break;
    }
    if (!failed && !this.stopped) this.caughtUp.add(keyword);
    return { found, added };
  }

  private async unseen(videos: SearchVideo[]): Promise<SearchVideo[]> {
    const candidates = videos.filter((video) => !this.rejected.has(video.aid));
    const processed = await Database.getInstance().getProcessedVideoIds(
      candidates.map((video) => video.aid),
    );
    return candidates.filter((video) => !processed.has(`aid:${video.aid}`));
  }

  /** Store the video if it passes the rules. */
  private async admit(
    video: SearchVideo,
    keyword: string,
  ): Promise<VideoData | "rejected" | "failed"> {
    const reject = () => {
      this.rejected.set(video.aid, video.pubdate);
      return "rejected" as const;
    };
    const release = await sharedApiRateLimiter.acquire();
    try {
      const detail = await fetchVideoFullDetail({ bvid: video.bvid });
      // Hidden or already deleted: other paths decide how to mark it.
      if (!detail) return reject();
      const { videoData } = await this.details.processVideoDetailResponse(
        detail.data,
        { storeOwner: false },
      );
      if (!(await filterVideo(videoData))) return reject();
      const { video: stored } = await this.details.processFetchedVideoDetail(
        video.bvid,
        detail.data,
        { processRelated: false },
      );
      if (!stored) return reject();
      const minutes = Math.round((Date.now() / 1000 - video.pubdate) / 60);
      logger.info(
        `Search for ${keyword} added ${video.bvid}, published ${minutes} min ago`,
      );
      return stored;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("VIDEO_UNAVAILABLE:")
      ) {
        return reject();
      }
      logger.warn(
        `Search could not process ${video.bvid}:`,
        error instanceof Error ? error.message : error,
      );
      return "failed";
    } finally {
      release();
    }
  }
}

/**
 * Search now and again one interval after each round ends. Returns a stop
 * function for graceful shutdown.
 */
export function startVideoSearch(): () => void {
  const search = new VideoSearch();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      await search.runRound();
    } catch (error) {
      logger.error("Search round failed:", error);
    }
    if (!stopped) timer = setTimeout(run, config.search.intervalMs);
  };
  void run();
  return () => {
    stopped = true;
    search.stop();
    clearTimeout(timer);
  };
}
