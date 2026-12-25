import { Database } from "../database";
import { exportData } from "../utils/exporter/exporter";
import { logger } from "../utils/logger";

const INTERVAL_MS = 3600_000;
/** Videos stored longer ago than this are left alone. */
const MAX_AGE_MS = 30 * 86400_000;
/**
 * Newer videos may still be on their way through a tracker, or exported but not
 * yet in the hourly copy of the MySQL table that they are compared with.
 */
const MIN_AGE_MS = 2 * 3600_000;
const BATCH_SIZE = 2000;

/** Export one bounded batch of passed videos that never reached MySQL. */
export async function exportMissedVideos(
  db: Pick<Database, "getUnexportedVideos"> = Database.getInstance(),
): Promise<void> {
  const now = Date.now();
  const videos = await db.getUnexportedVideos({
    createdFrom: new Date(now - MAX_AGE_MS),
    createdBefore: new Date(now - MIN_AGE_MS),
    limit: BATCH_SIZE,
  });
  if (videos.length === 0) return;
  logger.info(`Exporting ${videos.length} videos missing from MySQL`);
  await exportData(videos);
}

/**
 * Run the catch-up now and again one interval after each pass ends. Returns a
 * stop function for graceful shutdown.
 */
export function startExportCatchUp(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      await exportMissedVideos();
    } catch (error) {
      logger.error("Export catch-up failed:", error);
    }
    if (!stopped) timer = setTimeout(run, INTERVAL_MS);
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
