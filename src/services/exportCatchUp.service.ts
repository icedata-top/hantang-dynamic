import { Database } from "../database";
import type { StoredPosition } from "../database/videos";
import { exportData } from "../utils/exporter/exporter";
import type { ExportedVideo } from "../utils/exporter/mysql";
import { logger } from "../utils/logger";
import { classifyVocalSynth } from "../utils/vocalSynth";

const INTERVAL_MS = 3600_000;
/** Videos stored longer ago than this are left alone. */
const MAX_AGE_MS = 7 * 86400_000;
/**
 * Newer videos may still be on their way through a tracker, or exported but not
 * yet in the hourly copy of the MySQL table that they are compared with.
 */
const MIN_AGE_MS = 2 * 3600_000;
/** Limits of one pass: videos written, and queries to find them. */
const MAX_WRITTEN = 2000;
const MAX_QUERIES = 25;

/**
 * Export one bounded batch of passed videos that never reached MySQL, leaving
 * out those that are not about vocal synthesis. Those stay unexported and are
 * found again, so a pass begins after the last video the previous one examined.
 *
 * Returns where the next pass begins: after that video, with the oldest video
 * again once all were examined, or unchanged when the write failed.
 */
export async function exportMissedVideos(
  db: Pick<Database, "getUnexportedVideos"> = Database.getInstance(),
  start?: StoredPosition,
): Promise<StoredPosition | undefined> {
  const now = Date.now();
  const wanted: ExportedVideo[] = [];
  let position = start;
  for (let i = 0; i < MAX_QUERIES && wanted.length < MAX_WRITTEN; i++) {
    const limit = MAX_WRITTEN - wanted.length;
    const videos = await db.getUnexportedVideos({
      createdFrom: new Date(now - MAX_AGE_MS),
      createdBefore: new Date(now - MIN_AGE_MS),
      after: position,
      limit,
    });
    wanted.push(...videos.filter((v) => classifyVocalSynth(v) !== "reject"));
    if (videos.length < limit) {
      position = undefined;
      break;
    }
    position = videos[videos.length - 1];
  }
  if (wanted.length === 0) return position;
  logger.info(`Exporting ${wanted.length} videos missing from MySQL`);
  const results = await exportData(wanted);
  return results.every(({ success }) => success) ? position : start;
}

/**
 * Run the catch-up now and again one interval after each pass ends. Returns a
 * stop function for graceful shutdown.
 */
export function startExportCatchUp(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let position: StoredPosition | undefined;
  const run = async () => {
    try {
      position = await exportMissedVideos(Database.getInstance(), position);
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
