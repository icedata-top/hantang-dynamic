import { config } from "../config";
import type { VideoData } from "../types";
import { logger } from "./logger";
import { lacksVirtualSingerTrace, namesVirtualSinger } from "./vocalSynth";

export const filterVideo = async (
  videoData: VideoData,
): Promise<VideoData | null> => {
  const contentToCheck = [
    videoData.title.toLowerCase(),
    videoData.description.toLowerCase(),
    videoData.tag.toLowerCase(),
  ].join(" ");

  if (
    Array.isArray(config.whitelist.video.typeIds) &&
    config.whitelist.video.typeIds.length > 0
  ) {
    // A listed tid_v2 also admits the video; the list never restricts.
    if (
      !config.whitelist.video.typeIds.includes(videoData.type_id) &&
      (videoData.tid_v2 === undefined ||
        !config.whitelist.video.tidV2.includes(videoData.tid_v2))
    ) {
      let inwhite = false;
      if (
        Array.isArray(config.whitelist.video.contentKeywords) &&
        config.whitelist.video.contentKeywords.length > 0
      ) {
        for (const keyword of config.whitelist.video.contentKeywords) {
          if (contentToCheck.includes(keyword.toLowerCase())) {
            logger.debug(
              `${videoData.bvid} 包含白名单关键字 "${keyword}"，忽略类型检查: ${videoData.title}`,
            );
            inwhite = true;
            break;
          }
        }
      }
      if (!inwhite) {
        logger.debug(
          `忽略类型 ${videoData.type_id}(${videoData.bvid}): ${videoData.title}`,
        );
        return null;
      }
    }
  }

  // Check copyright whitelist
  if (
    Array.isArray(config.whitelist.video.copyrightTypes) &&
    config.whitelist.video.copyrightTypes.length > 0 &&
    videoData.copyright !== undefined
  ) {
    if (!config.whitelist.video.copyrightTypes.includes(videoData.copyright)) {
      let inwhite = false;
      if (
        Array.isArray(config.whitelist.video.contentKeywords) &&
        config.whitelist.video.contentKeywords.length > 0
      ) {
        for (const keyword of config.whitelist.video.contentKeywords) {
          if (contentToCheck.includes(keyword.toLowerCase())) {
            logger.debug(
              `${videoData.bvid} 包含白名单关键字 "${keyword}"，忽略版权检查: ${videoData.title}`,
            );
            inwhite = true;
            break;
          }
        }
      }
      if (!inwhite) {
        logger.debug(
          `忽略版权 ${videoData.copyright}(${videoData.bvid}): ${videoData.title}`,
        );
        return null;
      }
    }
  }

  // Check content blacklist
  if (
    Array.isArray(config.processing.filtering.contentBlacklist) &&
    config.processing.filtering.contentBlacklist.length > 0
  ) {
    for (const keyword of config.processing.filtering.contentBlacklist) {
      if (contentToCheck.includes(keyword.toLowerCase())) {
        logger.debug(
          `${videoData.bvid} 忽略包含黑名单关键字 "${keyword}": ${videoData.title}`,
        );
        return null;
      }
    }
  }

  // These keywords count in the description only when no virtual singer is named.
  for (const keyword of config.processing.filtering
    .contentBlacklistUnlessSingerNamed) {
    const word = keyword.toLowerCase();
    if (
      videoData.title.toLowerCase().includes(word) ||
      videoData.tag.toLowerCase().includes(word) ||
      (videoData.description.toLowerCase().includes(word) &&
        !namesVirtualSinger(videoData))
    ) {
      logger.debug(
        `${videoData.bvid} 忽略包含黑名单关键字 "${keyword}": ${videoData.title}`,
      );
      return null;
    }
  }

  // In the listed zones, require a trace of a virtual singer. type_id names the
  // zone only when there is no tid_v2.
  const { traceRequiredTidV2, traceRequiredTypeIds } =
    config.processing.filtering;
  const traceRequired = videoData.tid_v2
    ? traceRequiredTidV2.includes(videoData.tid_v2)
    : traceRequiredTypeIds.includes(videoData.type_id);
  if (traceRequired && lacksVirtualSingerTrace(videoData)) {
    logger.debug(
      `${videoData.bvid} 忽略无虚拟歌手痕迹的视频: ${videoData.title}`,
    );
    return null;
  }

  return videoData;
};
