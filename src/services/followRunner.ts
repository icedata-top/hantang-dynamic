import { join } from "node:path";
import type { AxiosInstance } from "axios";
import {
  createAccountRelationClient,
  isAccountAuthError,
  isRiskControlError,
  RISK_CONTROL_FIRST_PAUSE_MS,
  RISK_CONTROL_REPEAT_PAUSE_MS,
} from "../api/client";
import { FOLLOW_LIMIT_REACHED } from "../api/relation";
import { StateManager } from "../core/state";
import {
  createCookieJarFromNetscape,
  parseNetscapeCookieFile,
} from "../utils/cookieFile";
import { logger } from "../utils/logger";

/**
 * Follows one account's list to its end, through risk control, limits and
 * network failures. It is meant to run beside the tracker for days or weeks.
 */

export const BATCH_SIZE = 50;

/**
 * Refusals that pass with time: 22015 (the account is "abnormal"), and too many
 * or intercepted requests. Code -352 and HTTP 412 arrive as errors.
 */
const PASSING_REFUSALS: ReadonlySet<number> = new Set([
  22015, -412, -509, -799,
]);

/**
 * A relation client on the cookie file as it is now. The tracker replaces an
 * account's cookies every few days, so another process reads them anew for each
 * use, never writes them back, and keeps its ticket in a state file of its own.
 */
export function relationSession(
  cookieFilePath: string,
  uid: string,
  stateDirectory: string,
): { client: AxiosInstance; csrf: string } {
  const cookies = parseNetscapeCookieFile(cookieFilePath);
  const csrf = cookies.find((cookie) => cookie.name === "bili_jct")?.value;
  if (!csrf) throw new Error(`uid=${uid}: no bili_jct cookie`);
  const client = createAccountRelationClient(
    createCookieJarFromNetscape(cookies, cookieFilePath),
    // No path: cookies that a response sets are not saved.
    "",
    new StateManager(join(stateDirectory, `state-${uid}.json`)),
    `uid=${uid}`,
  );
  return { client, csrf };
}

/** A wait after a refusal, which a new run takes up where it was. */
export interface FollowPause {
  /** When the wait ends (ms). */
  until: number;
  /** Waits since the last batch that got through. */
  count: number;
}

export interface FollowJob {
  label: string;
  /** The uploaders to follow, most wanted first. */
  mids: readonly string[];
  /** The number of followings to stop at. */
  limit: number;
  /** Everyone our accounts follow now, and how many this one follows. */
  listFollowed(): Promise<{ followed: Set<string>; own: number }>;
  follow(
    mids: string[],
  ): Promise<{ code: number; message: string; failedMids: string[] }>;
  /** Uploaders who could not be followed, which later runs skip. */
  refused: ReadonlySet<string>;
  recordRefused(mids: string[]): void;
  /** The wait that the last run was in, if any. */
  pause?: FollowPause;
  /** Keep the current wait; undefined once a batch has got through. */
  savePause(pause: FollowPause | undefined): void;
  /** The wait after a failed request. */
  retryMs: number;
  batchMs(): number;
  sleep(ms: number): Promise<void>;
}

/**
 * - `done`: nothing is left to follow, or the account is full.
 * - `limit`: bilibili's following limit.
 * - `refused`: a code that is not known to pass with time.
 * - `auth`: the login does not work.
 */
export type FollowOutcome = "done" | "limit" | "refused" | "auth";

export async function followList(job: FollowJob): Promise<FollowOutcome> {
  const { label } = job;
  const refused = new Set(job.refused);
  let pauses = job.pause?.count ?? 0;
  // Bilibili does not say why a follow of a batch failed. Only a later batch
  // that gets through shows that it was about the uploader, not the account.
  let pending: string[] = [];
  let todo: string[] | undefined;

  // The following lists are the record of what has been done, so the list is
  // read again after every interruption, and a new run just starts again.
  const remaining = async () => {
    const { followed, own } = await job.listFollowed();
    logger.info(`${label}: follows ${own}`);
    return job.mids
      .filter((mid) => !followed.has(mid) && !refused.has(mid))
      .slice(0, Math.max(0, job.limit - own));
  };

  const pause = async (reason: string) => {
    const wait =
      pauses++ === 0
        ? RISK_CONTROL_FIRST_PAUSE_MS
        : RISK_CONTROL_REPEAT_PAUSE_MS;
    logger.warn(`${label}: ${reason}, going on in ${wait / 3600_000} h`);
    pending = [];
    todo = undefined;
    job.savePause({ until: Date.now() + wait, count: pauses });
    await job.sleep(wait);
  };

  // A restart must not send a refused account its next batch early.
  const left = (job.pause?.until ?? 0) - Date.now();
  if (left > 0) {
    logger.info(
      `${label}: still waiting, going on in ${(left / 3600_000).toFixed(1)} h`,
    );
    await job.sleep(left);
  }

  while (true) {
    try {
      todo ??= await remaining();
      if (todo.length === 0) return "done";
      const batch = todo.slice(0, BATCH_SIZE);
      const result = await job.follow(batch);
      if (result.code === FOLLOW_LIMIT_REACHED) {
        logger.warn(`${label}: bilibili's following limit is reached`);
        return "limit";
      }
      if (PASSING_REFUSALS.has(result.code)) {
        await pause(`refused with code ${result.code} ${result.message}`);
        continue;
      }
      if (result.code !== 0) {
        logger.error(
          `${label}: a batch was refused with code ${result.code} ${result.message}; stopping`,
        );
        return "refused";
      }
      if (result.failedMids.length === batch.length) {
        // A limit or risk control that does not name itself.
        await pause("every follow of a batch failed");
        continue;
      }
      for (const mid of pending) refused.add(mid);
      if (pending.length > 0) job.recordRefused(pending);
      pending = result.failedMids;
      if (pauses > 0) job.savePause(undefined);
      pauses = 0;
      todo = todo.slice(batch.length);
      logger.info(
        `${label}: followed ${batch.length - result.failedMids.length}/${batch.length}, ${todo.length} left`,
      );
      if (todo.length > 0) await job.sleep(job.batchMs());
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (
        isRiskControlError(error) ||
        (typeof code === "number" && PASSING_REFUSALS.has(code))
      ) {
        await pause("risk control");
        continue;
      }
      if (isAccountAuthError(error)) {
        logger.error(`${label}: ${error.message}; stopping`);
        return "auth";
      }
      logger.error(
        `${label}: request failed, trying again in ${job.retryMs / 1000} s:`,
        error instanceof Error ? error.message : error,
      );
      todo = undefined;
      await job.sleep(job.retryMs);
    }
  }
}
