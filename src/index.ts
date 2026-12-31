import { config } from "./config";
import { loadAccounts } from "./core/account";
import { Database } from "./database";
import { initializeBuildInfo } from "./metrics/registry";
import { startMetricsServer, stopMetricsServer } from "./metrics/server";
import { startCookieRefresh } from "./services/cookieRefresh.service";
import { startDailyCoverageCheck } from "./services/dailyCoverage.service";
import { startExportCatchUp } from "./services/exportCatchUp.service";
import { MinuteHandler } from "./services/minute/minuteHandler";
import { SubtitleService } from "./services/subtitle.service";
import { DynamicTracker } from "./services/tracker";
import { logger } from "./utils/logger";
import { APP_VERSION } from "./version";

function argumentValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function updateInfoWhitelistArgument(args: string[]): string | undefined {
  const positions = args
    .map((argument, index) => (argument === "--pid-v2-whitelist" ? index : -1))
    .filter((index) => index >= 0);
  if (positions.length > 1) {
    throw new Error("--pid-v2-whitelist may only be provided once");
  }
  if (positions.length === 0) return undefined;
  const value = args[positions[0] + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error("--pid-v2-whitelist requires a comma-separated value");
  }
  return value;
}

function waitForShutdownSignal(): Promise<void> {
  return new Promise(() => {
    // Process lifetime is controlled by SIGINT/SIGTERM handlers.
  });
}

async function runTracker() {
  logger.info("Starting Bilibili Video Tracker");
  logger.debug("Configuration:", config);

  // Initialize Database
  await Database.getInstance().init();
  initializeBuildInfo(APP_VERSION);
  await startMetricsServer();

  const minuteHandler = config.minute.enabled ? new MinuteHandler() : null;
  minuteHandler?.start();
  // The daily refresh only matters to minute sampling.
  const stopDailyCoverageCheck = config.minute.enabled
    ? startDailyCoverageCheck()
    : null;
  const stopExportCatchUp = config.export.mysql.enabled
    ? startExportCatchUp()
    : null;

  // Load all configured accounts after starting cookie-independent tasks.
  const accounts = loadAccounts();
  logger.info(
    `Loaded ${accounts.length} account(s): ${accounts.map((a) => a.uid).join(", ")}`,
  );

  const stopCookieRefresh = await startCookieRefresh(accounts);

  const trackers = accounts.map((account) => new DynamicTracker(account));
  const subtitleService =
    config.subtitle.enabled && accounts.length > 0
      ? new SubtitleService(accounts)
      : null;
  subtitleService?.start();

  // Graceful shutdown
  const shutdown = async () => {
    logger.info("Stopping Tracker...");
    for (const tracker of trackers) {
      tracker.stop();
    }
    stopCookieRefresh();
    stopExportCatchUp?.();
    stopDailyCoverageCheck?.();
    if (minuteHandler) await minuteHandler.stop();
    if (subtitleService) await subtitleService.stop();
    await stopMetricsServer();
    try {
      await Database.getInstance().close();
      logger.info("Database connection closed");
    } catch (error) {
      logger.error("Error closing database connection:", error);
    }
    logger.info("Tracker stopped");
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Run account trackers independently. Cookie/auth failures must not stop
  // cookie-independent tasks such as the minute sampler.
  for (const tracker of trackers) {
    tracker.start().catch((error) => {
      logger.error("Tracker task exited unexpectedly:", error);
    });
  }

  await waitForShutdownSignal();
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes("--update-info")) {
    const {
      parsePidV2Whitelist,
      parseUpdateInfoPredicateArgument,
      runUpdateInfo,
    } = await import("./scripts/update-info");
    const whitelistValue = updateInfoWhitelistArgument(args);
    const where = parseUpdateInfoPredicateArgument(args);
    await runUpdateInfo({
      ...(whitelistValue === undefined
        ? {}
        : { pidV2Whitelist: parsePidV2Whitelist(whitelistValue) }),
      ...(where === undefined ? {} : { where }),
    });
    return;
  }

  if (args.includes("--pid-v2-whitelist")) {
    throw new Error("--pid-v2-whitelist requires --update-info");
  }

  if (args.includes("--reevaluate-collection")) {
    const { parseCollectionReevaluationArgs, runCollectionReevaluation } =
      await import("./scripts/reevaluate-collection");
    // Parse first: an incomplete command fails before any connection is made.
    const options = parseCollectionReevaluationArgs(
      args.filter((argument) => argument !== "--reevaluate-collection"),
    );
    const db = Database.getInstance();
    try {
      await db.init();
      await runCollectionReevaluation(db.getPool(), options);
    } finally {
      await db.close();
    }
    return;
  }

  if (args.includes("--init-schema")) {
    logger.info("Initializing database schema");
    const db = Database.getInstance();
    await db.init(config.database.url, { initializeSchema: true });
    await db.close();
    logger.info("Database schema initialization complete");
    return;
  }

  if (args.includes("--upgrade-video-history")) {
    logger.info("Upgrading video history TAG identity schema");
    const db = Database.getInstance();
    await db.init();
    await db.upgradeVideoHistory();
    await db.close();
    logger.info("Video history schema upgrade complete");
    return;
  }

  if (args.includes("--backfill-mission-ids")) {
    const { runMissionIdBackfill } = await import(
      "./scripts/backfill-mission-ids"
    );
    await runMissionIdBackfill();
    return;
  }

  if (
    args.includes("--keep-source") &&
    !args.includes("--backfill-video-daily")
  )
    throw new Error("--keep-source requires --backfill-video-daily");
  if (args.includes("--backfill-video-daily")) {
    const startDate = argumentValue(args, "--from");
    const endDate = argumentValue(args, "--through");
    if (
      args.some(
        (arg) => arg === "--batch-size" || arg.startsWith("--batch-size="),
      )
    ) {
      throw new Error(
        "--batch-size was replaced by --aid-batch-size (distinct aids, default 5000)",
      );
    }
    const batchSizeValue = argumentValue(args, "--aid-batch-size");
    if (!startDate || !endDate) {
      throw new Error(
        "--backfill-video-daily requires --from and --through dates",
      );
    }
    const { syncVideoDailyRange } = await import("./database/manualVideoDaily");
    const batchSize =
      batchSizeValue === undefined ? undefined : Number(batchSizeValue);
    const db = Database.getInstance();
    try {
      await db.init();
      await syncVideoDailyRange(db.getPool(), {
        startDate,
        endDate,
        schema: config.database.schema,
        aidBatchSize: batchSize,
        keepSource: args.includes("--keep-source"),
        businessTimezone: config.minute.collectionBusinessTimezone,
        onProgress: (message) => logger.info(message),
      });
    } finally {
      await db.close();
    }
    return;
  }

  // Check for tool mode
  if (args.includes("--repair")) {
    const repairIndex = args.indexOf("--repair");
    const filterCandidate = args[repairIndex + 1];
    const filter =
      filterCandidate && !filterCandidate.startsWith("--")
        ? filterCandidate
        : undefined;
    const fixAids = args.includes("--fix-aids");
    const { runRepairVideos } = await import("./scripts/repair-videos");
    await runRepairVideos(filter, { fixAids });
    return;
  }

  if (args.includes("--relation")) {
    const { runManageRelations } = await import("./scripts/manage-relations");
    await runManageRelations();
    return;
  }

  if (args.includes("--import")) {
    const { runImportCsv } = await import("./scripts/import-csv");
    await runImportCsv();
    return;
  }

  // Default: run tracker
  await runTracker();
}

main().catch(async (error) => {
  try {
    const { fatalExitsTotal } = await import("./metrics/registry");
    fatalExitsTotal.inc({ reason: "fatal_error" });
  } catch (metricsError) {
    logger.error("Failed to record fatal exit metric:", metricsError);
  }

  const message = `Fatal Error: ${error}\n${
    error instanceof Error ? error.stack : ""
  }`;
  logger.error(message);

  try {
    // Only import notify when needed to avoid circular dependency issues at startup if any
    const { notifyWarning } = await import("./utils/notifier/notifier");
    await notifyWarning(message);
  } catch (notifyError) {
    logger.error("Failed to send notification for fatal error:", notifyError);
  }

  process.exit(1);
});
