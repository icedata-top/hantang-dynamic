import { isAccountAuthError, isRiskControlError } from "../api/client";
import {
  fetchPlayerSubtitleTracks,
  fetchSubtitleJson,
  fetchSubtitleVideoView,
} from "../api/subtitle.js";
import { config } from "../config";
import type { AccountContext } from "../core/account";
import { Database } from "../database";
import type { UpsertSubtitleInput } from "../database/subtitles.js";
import {
  subtitleActiveJobs,
  subtitleJobDurationSeconds,
  subtitleJobsTotal,
  subtitleLastTerminalJobTimestampSeconds,
  subtitleLastTickTimestampSeconds,
  subtitleServiceRunning,
  subtitleTicksTotal,
  subtitleTracksTotal,
} from "../metrics/registry";
import {
  type BiliSubtitleStyle,
  isAiSubtitle,
  isManualSubtitle,
} from "../types/bilibili/subtitle.js";
import { logger } from "../utils/logger";

const NO_JOB_IDLE_SLEEP_MS = 10 * 60 * 1000;
/** First wait after bilibili's risk control refuses an account's subtitle requests. */
const RISK_CONTROL_FIRST_PAUSE_MS = 4 * 3600 * 1000;
/** Wait before each further retry while risk control keeps refusing that account. */
const RISK_CONTROL_REPEAT_PAUSE_MS = 24 * 3600 * 1000;

type SubtitleTickOutcome =
  | "no_job"
  | "no_account"
  | "skipped"
  | "has_manual"
  | "partial_manual"
  | "ai_only"
  | "no_subtitle"
  | "failed"
  | "skipped_after_retry"
  | "stopped"
  | "error";

function cancellableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(onDone, ms);

    function onDone() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onDone);
      resolve();
    }

    signal.addEventListener("abort", onDone, { once: true });
    if (signal.aborted) onDone();
  });
}

function accountUid(account: AccountContext): string {
  return account.uid || "unknown";
}

function getSubtitleStyle(json: BiliSubtitleStyle): BiliSubtitleStyle {
  return {
    font_size: json.font_size,
    font_color: json.font_color,
    background_alpha: json.background_alpha,
    background_color: json.background_color,
    Stroke: json.Stroke,
  };
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (!error || typeof error !== "object") return String(error);
  // The API client rejects a failed request with a plain object.
  const { message, status, code } = error as Record<string, unknown>;
  return `${message ?? "Request failed"} (status ${status}, code ${code})`;
}

export class SubtitleService {
  private readonly db = Database.getInstance();
  private readonly accounts: AccountContext[];
  private accountIndex = 0;
  private disabledAccountUids = new Set<string>();
  /** Per account uid: until this time (ms) the account sends no subtitle requests. */
  private pausedUntil = new Map<string, number>();
  /** Per account uid: risk-control pauses since the account's last completed job. */
  private riskControlPauses = new Map<string, number>();
  private isRunning = false;
  private loopPromise: Promise<void> | null = null;
  private abortController: AbortController | null = null;

  constructor(accounts: AccountContext[]) {
    if (accounts.length === 0) {
      throw new Error("SubtitleService requires at least one account");
    }
    this.accounts = accounts;
  }

  private get account(): AccountContext {
    return this.accounts[this.accountIndex];
  }

  start(): void {
    if (this.loopPromise) return;
    this.isRunning = true;
    this.abortController = new AbortController();
    subtitleServiceRunning.set({ uid: this.account.uid || "unknown" }, 1);
    this.loopPromise = this.loop(this.abortController.signal);
    logger.info(
      `Subtitle service started (interval=${config.subtitle.fetchIntervalMs}ms, uid=${this.account.uid || "unknown"})`,
    );
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.abortController?.abort();
    subtitleServiceRunning.set({ uid: this.account.uid || "unknown" }, 0);
    subtitleActiveJobs.set(0);
    logger.info("Subtitle service stopping");
    if (this.loopPromise) {
      await this.loopPromise;
    }
    this.abortController = null;
    logger.info("Subtitle service stopped");
  }

  private async loop(signal: AbortSignal): Promise<void> {
    while (this.isRunning) {
      let sleepMs = config.subtitle.fetchIntervalMs;
      try {
        subtitleLastTickTimestampSeconds.set(Date.now() / 1000);
        const outcome = await this.processOne();
        this.recordTick(outcome);
        if (outcome === "no_job") {
          sleepMs = Math.max(
            config.subtitle.fetchIntervalMs,
            NO_JOB_IDLE_SLEEP_MS,
          );
        } else if (outcome === "no_account") {
          sleepMs =
            this.msUntilNextRetry() ??
            Math.max(config.subtitle.fetchIntervalMs, NO_JOB_IDLE_SLEEP_MS);
        }
      } catch (error) {
        this.recordTick("error");
        logger.error("Subtitle service loop error:", error);
      }

      await cancellableSleep(sleepMs, signal);
    }

    this.loopPromise = null;
  }

  private recordTick(outcome: SubtitleTickOutcome): void {
    subtitleTicksTotal.inc({ outcome });
  }

  private isAvailable(account: AccountContext, now: number): boolean {
    const uid = accountUid(account);
    return (
      !this.disabledAccountUids.has(uid) &&
      (this.pausedUntil.get(uid) ?? 0) <= now
    );
  }

  /**
   * Make the first account in configured order that is neither disabled nor
   * paused the current one, so a paused account takes jobs again once its
   * pause is over. Returns null when every account is disabled or paused.
   */
  private selectAccount(): AccountContext | null {
    const now = Date.now();
    const index = this.accounts.findIndex((account) =>
      this.isAvailable(account, now),
    );
    if (index === -1) return null;
    this.accountIndex = index;
    return this.accounts[index];
  }

  /** Time until the earliest paused account may be retried; null if none is paused. */
  private msUntilNextRetry(): number | null {
    const now = Date.now();
    let earliest: number | null = null;
    for (const account of this.accounts) {
      const uid = accountUid(account);
      if (this.disabledAccountUids.has(uid)) continue;
      const until = this.pausedUntil.get(uid) ?? 0;
      if (until > now && (earliest === null || until < earliest)) {
        earliest = until;
      }
    }
    return earliest === null ? null : earliest - now;
  }

  /**
   * Stop using an account for a while after risk control: 4 h the first time,
   * then 24 h per further refusal until it completes a job again.
   */
  private pauseAccount(account: AccountContext, error: Error): void {
    const uid = accountUid(account);
    const pauses = this.riskControlPauses.get(uid) ?? 0;
    const pauseMs =
      pauses === 0 ? RISK_CONTROL_FIRST_PAUSE_MS : RISK_CONTROL_REPEAT_PAUSE_MS;
    this.riskControlPauses.set(uid, pauses + 1);
    const until = Date.now() + pauseMs;
    this.pausedUntil.set(uid, until);
    logger.warn(
      `[uid=${uid}] Risk control on subtitle requests; pausing this account for ` +
        `${pauseMs / 3600_000}h, next retry at ${new Date(until).toISOString()}: ${error.message}`,
    );
  }

  private disableAccount(account: AccountContext, error: Error): void {
    const uid = accountUid(account);
    if (!this.disabledAccountUids.has(uid)) {
      this.disabledAccountUids.add(uid);
      const message =
        `[uid=${uid}] Subtitle account auth failed; disabling this account for subtitle jobs.\n` +
        `${error.message}`;
      logger.error(message);
    }

    if (this.disabledAccountUids.size >= this.accounts.length) {
      logger.error("All subtitle accounts are disabled by auth failures");
      return;
    }
    const nextAccount = this.accounts.find((candidate) =>
      this.isAvailable(candidate, Date.now()),
    );
    if (nextAccount) {
      logger.warn(
        `[uid=${uid}] Switching subtitle service to uid=${accountUid(nextAccount)}`,
      );
    }
  }

  private async processOne(): Promise<SubtitleTickOutcome> {
    // With every account disabled or paused, leave the jobs pending.
    if (!this.selectAccount()) return "no_account";

    const job = await this.db.selectNextSubtitleJob();
    if (!job) return "no_job";

    const endJob = subtitleJobDurationSeconds.startTimer();
    subtitleActiveJobs.set(1);
    try {
      if (job.isDeleted || !job.bvid) {
        await this.db.updateSubtitleState(job.aid, "skipped");
        subtitleJobsTotal.inc({ outcome: "skipped" });
        subtitleLastTerminalJobTimestampSeconds.set(Date.now() / 1000);
        return "skipped";
      }

      logger.info(
        `Fetching subtitles for aid=${job.aid} bvid=${job.bvid} view=${job.lastView?.toString() ?? "unknown"}`,
      );

      // Retry the job with the next account when one is refused; the job
      // stays pending without a recorded failure once none is left.
      let account = this.selectAccount();
      while (account) {
        try {
          const outcome = await this.processJobWithCurrentAccount(
            job.aid,
            job.bvid,
          );
          this.riskControlPauses.delete(accountUid(account));
          return outcome;
        } catch (error) {
          if (isRiskControlError(error)) {
            this.pauseAccount(account, error);
          } else if (isAccountAuthError(error)) {
            this.disableAccount(account, error);
          } else {
            throw error;
          }
        }
        account = this.selectAccount();
      }
      return "no_account";
    } catch (error) {
      const message = getErrorMessage(error);
      const failure = await this.db.recordSubtitleFailure(job.aid, message);
      const outcome =
        failure.state === "skipped" ? "skipped_after_retry" : "failed";
      subtitleJobsTotal.inc({ outcome });
      if (outcome === "skipped_after_retry") {
        subtitleLastTerminalJobTimestampSeconds.set(Date.now() / 1000);
      }
      logger.error(
        `Subtitle job failed for aid=${job.aid} failure_count=${failure.failureCount}: ${message}`,
      );
      return outcome;
    } finally {
      subtitleActiveJobs.set(0);
      endJob();
    }
  }

  private async processJobWithCurrentAccount(
    aid: bigint,
    jobBvid: string,
  ): Promise<SubtitleTickOutcome> {
    const view = await fetchSubtitleVideoView(
      this.account.webInterfaceClient,
      aid,
    );
    if (!view) {
      await this.db.updateSubtitleState(aid, "skipped");
      subtitleJobsTotal.inc({ outcome: "skipped" });
      subtitleLastTerminalJobTimestampSeconds.set(Date.now() / 1000);
      return "skipped";
    }

    const bvid = view.bvid || jobBvid;
    let allPagesHaveManual = view.pages.length > 0;
    let anyManual = false;
    let anyAi = false;
    const subtitles: UpsertSubtitleInput[] = [];
    let playerRequested = false;

    for (const page of view.pages) {
      let pageHasManual = await this.db.cidHasManualSubtitle(aid, page.cid);
      anyManual = anyManual || pageHasManual;
      anyAi = anyAi || (await this.db.cidHasAiSubtitle(aid, page.cid));
      if (pageHasManual) {
        continue;
      }

      // A video with hundreds of parts must not arrive as one burst, which
      // risk control refuses.
      if (playerRequested) {
        const signal = this.abortController?.signal;
        if (signal) {
          await cancellableSleep(config.application.apiWaitTime, signal);
          // The job stays pending and starts over after the restart.
          if (signal.aborted) return "stopped";
        }
      }
      playerRequested = true;

      const tracks = await fetchPlayerSubtitleTracks(
        this.account.playerClient,
        bvid,
        page.cid,
      );
      for (const track of tracks) {
        if (!track.subtitle_url) continue;

        const subtitleJson = await fetchSubtitleJson(track.subtitle_url);
        if (isManualSubtitle(track)) {
          pageHasManual = true;
          anyManual = true;
        }
        if (isAiSubtitle(track)) anyAi = true;

        subtitles.push({
          aid,
          cid: page.cid,
          lan: track.lan,
          lanDoc: track.lan_doc || null,
          subtitleType: track.type,
          aiType: track.ai_type,
          aiStatus: track.ai_status,
          body: subtitleJson.body,
          style: getSubtitleStyle(subtitleJson),
        });
      }
      if (!pageHasManual) allPagesHaveManual = false;
    }

    const storedResult = await this.db.upsertSubtitlesBatch(subtitles);
    if (storedResult.insertedCount > 0) {
      subtitleTracksTotal.inc({ kind: "total" }, storedResult.insertedCount);
      subtitleTracksTotal.inc(
        { kind: "manual" },
        storedResult.insertedManualCount,
      );
      subtitleTracksTotal.inc({ kind: "ai" }, storedResult.insertedAiCount);
    }

    const nextState = allPagesHaveManual
      ? "has_manual"
      : anyManual
        ? "partial_manual"
        : anyAi
          ? "ai_only"
          : "no_subtitle";
    await this.db.updateSubtitleState(aid, nextState);
    subtitleJobsTotal.inc({ outcome: nextState });
    subtitleLastTerminalJobTimestampSeconds.set(Date.now() / 1000);
    return nextState;
  }
}
