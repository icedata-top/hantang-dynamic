import { config } from "../config";
import { Database } from "../database";
import { runRepairVideosWithDatabase } from "../scripts/repair-videos";
import { logger } from "../utils/logger";
import { notifyWarning } from "../utils/notifier/notifier";

/** Noon in Beijing, hours after the day's rows have been written. */
const CHECK_HOUR_UTC = 4;
/** A refresh that reached a smaller share of the videos is reported. */
const MIN_SHARE = 0.9;
/** Videos marked deleted that one day's run refetches at most. */
const MAX_REFETCHED = 200;
/** PostgreSQL error code of a statement canceled by its timeout. */
const QUERY_CANCELED = "57014";

function businessDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: config.minute.collectionBusinessTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function checkDailyCoverage(): Promise<void> {
  const date = businessDate();
  const { refreshed, recent } =
    await Database.getInstance().getDailyRefreshCoverage(date);
  const share = recent === 0 ? 0 : refreshed / recent;
  const message = `Daily refresh for ${date} covers ${(share * 100).toFixed(1)}% of videos: ${refreshed} of the ${recent} refreshed in the last 7 days`;
  if (share >= MIN_SHARE) {
    logger.info(message);
    return;
  }
  logger.warn(message);
  await notifyWarning(message);
}

/**
 * Refetch videos marked deleted that still gain views. A refetch that finds one
 * public and passing clears the mark and lets it be sampled again.
 */
async function refetchMarkedVideos(): Promise<void> {
  const db = Database.getInstance();
  let bvids: string[];
  try {
    bvids = await db.getMarkedVideosWithDailyGain(
      businessDate(),
      MAX_REFETCHED,
    );
  } catch (error) {
    if ((error as { code?: string }).code !== QUERY_CANCELED) throw error;
    logger.warn("Selection of marked videos to refetch timed out:", error);
    return;
  }
  if (bvids.length === 0) return;
  logger.info(
    `Refetching ${bvids.length} videos marked deleted that still gain views`,
  );
  await runRepairVideosWithDatabase(db, undefined, { bvids });
}

/**
 * Check the coverage of the daily refresh and refetch marked videos every day at
 * 04:00 UTC. Returns a stop function for graceful shutdown.
 */
export function startDailyCoverageCheck(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const now = Date.now();
    const next = new Date(now);
    next.setUTCHours(CHECK_HOUR_UTC, 0, 0, 0);
    if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
    timer = setTimeout(run, next.getTime() - now);
  };
  const run = async () => {
    try {
      await checkDailyCoverage();
    } catch (error) {
      logger.error("Daily coverage check failed:", error);
    }
    try {
      await refetchMarkedVideos();
    } catch (error) {
      logger.error("Refetch of marked videos failed:", error);
    }
    if (!stopped) schedule();
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
