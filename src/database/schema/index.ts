import type { Pool } from "pg";
import { logger } from "../../utils/logger.js";
import { initCollectionQueueSchema } from "./collection_queue.js";
import {
  initCollectionStateSchema,
  repairInactiveVideoCollectionStates,
} from "./collection_state.js";
import { initCollectionWhitelistSchema } from "./collection_whitelist.js";
import { initCronUserStats } from "./cron/user_stats.js";
import { initCronVideoDaily } from "./cron/video_daily.js";
import { initCronVideoDailyLatest } from "./cron/video_daily_latest.js";
import { initCronVideoStatic } from "./cron/video_static.js";
import { initDynamicsSchema } from "./dynamics.js";
import { initFunctionsSchema } from "./functions.js";
import { initPidV2NamesSchema } from "./pid_v2_names.js";
import { initUserHistorySchema } from "./user_history.js";
import { initUsersSchema } from "./users.js";
import { initVideoDailySchema } from "./video_daily.js";
import { initVideoDailyLatestSchema } from "./video_daily_latest.js";
import { initVideoHistorySchema } from "./video_history.js";
import { initVideoMinuteSchema } from "./video_minute.js";
import { initVideoStaticSchema } from "./video_static.js";
import { initVideoSubtitlesSchema } from "./video_subtitles.js";
import { initVideosSchema } from "./videos.js";
import { initWatchLaterSchema } from "./watchLater.js";

export async function initializeSchema(
  pool: Pool,
  schema: string,
): Promise<void> {
  logger.info("Initializing database schema");

  await initFunctionsSchema(pool);

  await Promise.all([
    initVideosSchema(pool),
    initDynamicsSchema(pool),
    initUsersSchema(pool),
    initVideoDailySchema(pool),
    initVideoDailyLatestSchema(pool),
    initVideoMinuteSchema(pool),
    initVideoStaticSchema(pool),
    initPidV2NamesSchema(pool),
    initCollectionWhitelistSchema(pool),
  ]);

  await initVideoHistorySchema(pool);

  // Before the collection state: its minute trigger writes the crossing table,
  // and the application may be running while this does.
  await initCollectionQueueSchema(pool);

  await Promise.all([
    initUserHistorySchema(pool),
    initCollectionStateSchema(pool),
  ]);

  await repairInactiveVideoCollectionStates(pool);

  await Promise.all([
    initCronVideoDaily(pool, schema),
    initCronVideoDailyLatest(pool, schema),
    initCronVideoStatic(pool, schema),
    initCronUserStats(pool, schema),
  ]);

  await initVideoSubtitlesSchema(pool);
  await initWatchLaterSchema(pool);

  logger.info("Database schema initialized");
}
