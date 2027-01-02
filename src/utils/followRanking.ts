import {
  type ChineseVsingerEvidence,
  chineseVsingerCreator,
} from "./chineseVsinger";

/**
 * Orders uploaders by how many more collected videos a month following them is
 * expected to bring, and shares them out between accounts. Pure functions.
 */

/** The stretch of stored videos that a monthly upload rate is taken from. */
export const RATE_WINDOW_MONTHS = 6;
export const MIN_FANS = 50;
const RATE_WINDOW_SECONDS = RATE_WINDOW_MONTHS * 30.4 * 86400;

export interface UploaderVideo {
  pubdate: number | null;
  evidence: ChineseVsingerEvidence;
  /** Listed in video_static. */
  collected: boolean;
}

/**
 * The uploads that an outside catalogue lists for an uploader, and how many of
 * those worth collecting never reached this database.
 */
export interface CatalogueRecord {
  wanted: number;
  missed: number;
}

export interface Uploader {
  mid: string;
  name: string;
  fans: number;
  videos: UploaderVideo[];
  catalogue?: CatalogueRecord;
}

export interface RankedUploader {
  mid: string;
  name: string;
  fans: number;
  total: number;
  chinese: number;
  share: number;
  recentShare: number;
  /** Collected or wanted uploads a month. */
  monthly: number;
  /** Share of the wanted uploads expected to be missed without following. */
  missShare: number;
  /** `monthly * missShare`, what the list is ordered by. */
  gain: number;
}

export interface FollowFunnel {
  candidates: number;
  /** Dropped by each criterion, applied in this order. */
  fewFans: number;
  fewChinese: number;
  lowShare: number;
  lowRecentShare: number;
  alreadyFollowed: number;
  listed: number;
}

export function rankUploaders(
  uploaders: Iterable<Uploader>,
  options: {
    followed: ReadonlySet<string>;
    catalogueMonths: number;
    now: number;
  },
): {
  list: RankedUploader[];
  funnel: FollowFunnel;
  /** Missed share of the catalogue across the listed uploaders. */
  baseMissShare: number;
} {
  const funnel: FollowFunnel = {
    candidates: 0,
    fewFans: 0,
    fewChinese: 0,
    lowShare: 0,
    lowRecentShare: 0,
    alreadyFollowed: 0,
    listed: 0,
  };
  const qualified: Array<{
    uploader: Uploader;
    creator: ReturnType<typeof chineseVsingerCreator>;
  }> = [];
  const since = options.now - RATE_WINDOW_SECONDS;

  for (const uploader of uploaders) {
    funnel.candidates++;
    if (uploader.fans <= MIN_FANS) {
      funnel.fewFans++;
      continue;
    }
    const creator = chineseVsingerCreator(uploader.videos);
    if (creator.chinese < 2) {
      funnel.fewChinese++;
      continue;
    }
    if (creator.share < 0.5) {
      funnel.lowShare++;
      continue;
    }
    if (creator.recentShare < 0.5) {
      funnel.lowRecentShare++;
      continue;
    }
    if (options.followed.has(uploader.mid)) {
      funnel.alreadyFollowed++;
      continue;
    }
    qualified.push({ uploader, creator });
  }

  // How often videos are missed among the very uploaders being ranked.
  let allWanted = 0;
  let allMissed = 0;
  for (const { uploader } of qualified) {
    allWanted += uploader.catalogue?.wanted ?? 0;
    allMissed += uploader.catalogue?.missed ?? 0;
  }
  const baseMissShare = allWanted ? allMissed / allWanted : 0;

  const list = qualified.map(({ uploader, creator }): RankedUploader => {
    const { wanted = 0, missed = 0 } = uploader.catalogue ?? {};
    const collectedRate =
      uploader.videos.filter((v) => v.collected && (v.pubdate ?? 0) >= since)
        .length / RATE_WINDOW_MONTHS;
    // Videos that were missed are not among the collected ones, so for such an
    // uploader the catalogue can show more uploads than the database does.
    const monthly =
      missed > 0
        ? Math.max(collectedRate, wanted / options.catalogueMonths)
        : collectedRate;
    // One video's worth of the average, so that a short history says little.
    const missShare = (missed + baseMissShare) / (wanted + 1);
    return {
      mid: uploader.mid,
      name: uploader.name,
      fans: uploader.fans,
      total: creator.total,
      chinese: creator.chinese,
      share: creator.share,
      recentShare: creator.recentShare,
      monthly,
      missShare,
      gain: monthly * missShare,
    };
  });

  list.sort(
    (a, b) =>
      b.gain - a.gain || b.chinese - a.chinese || Number(a.mid) - Number(b.mid),
  );
  funnel.listed = list.length;
  return { list, funnel, baseMissShare };
}

/**
 * Deal the ranked uploaders to the accounts that have room, each to the one
 * with the largest part of its room left, so that both get early ones.
 */
export function assignToAccounts<T extends { mid: string }>(
  list: readonly T[],
  rooms: ReadonlyArray<{ uid: string; room: number }>,
): Map<string, T[]> {
  const assigned = new Map<string, T[]>(rooms.map(({ uid }) => [uid, []]));
  const open = rooms.filter(({ room }) => room > 0);
  for (const uploader of list) {
    let best: { uid: string; left: number } | undefined;
    for (const { uid, room } of open) {
      const left = (room - (assigned.get(uid)?.length ?? 0)) / room;
      if (left > 0 && (!best || left > best.left)) best = { uid, left };
    }
    if (!best) break;
    assigned.get(best.uid)?.push(uploader);
  }
  return assigned;
}
