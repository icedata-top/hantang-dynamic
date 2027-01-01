import type { WatchLaterAction } from "../../database/watchLater";
import {
  watchLaterEnabledAccounts,
  watchLaterReconciliationsTotal,
} from "../../metrics/registry";
import type { CompleteVideoMinuteTuple } from "../../types/models/minute";
import { sleep } from "../../utils/datetime";
import { logger } from "../../utils/logger";
import { ToViewRateLimitError } from "./toview";
import {
  CAPACITY_BLOCKED_CODE,
  fetchWatchLaterSnapshot,
  mutateWatchLater,
  VIDEO_DELETED_CODE,
  type WatchLaterAccountContext,
  WatchLaterMutationPrePostAbortError,
  type WatchLaterSnapshot,
} from "./watchLaterApi";

export const WATCH_LATER_CAPACITY = 980;
const MUTATION_DELAY_MS = 1_000;
const CYCLE_DEADLINE_MS = 14 * 60_000;
/**
 * Bilibili allows an account about 1,000 deletes in each of the two 12-hour
 * windows that start at 00:00 and 12:00 UTC, and answers -702 after that.
 */
const DELETE_QUOTA_WINDOW_MS = 12 * 60 * 60_000;
type Delay = (milliseconds: number) => Promise<void>;

export interface WatchLaterDatabase {
  getDesiredWatchLaterSet(
    targetCount: number,
    listedAids: readonly bigint[],
  ): Promise<bigint[]>;
  syncWatchLaterSnapshot(
    accountId: bigint,
    aids: bigint[],
    pidV2Metadata: ReadonlyArray<{ aid: bigint; pidV2: number }>,
    tidV2Metadata: ReadonlyArray<{ aid: bigint; tidV2: number }>,
  ): Promise<number>;
}

export interface WatchLaterReconciliationResult {
  reason:
    | "completed"
    | "deadline"
    | "stopped"
    | "capacity_blocked"
    | "rate_limited"
    | "delete_quota_used"
    | "ambiguous";
  added: number;
  deleted: number;
}

export interface WatchLaterManagementOptions {
  shouldContinue?(): boolean;
  delay?: Delay;
  now?(): number;
  onHealthyAccounts?(accountIds: ReadonlySet<bigint>): void;
  /** The counters each list read of the scan brought. */
  onListSamples?(samples: CompleteVideoMinuteTuple[]): void;
  isAccountRateLimited?(accountId: bigint): boolean;
  onAccountRateLimited?(accountId: bigint): void;
  onAccountRecovered?(accountId: bigint): void;
  /**
   * Accounts Bilibili answered -702 to a list change in this cycle. Kept by the
   * caller, which empties it before the next one. Their lists are still read.
   */
  refusedChangeAccountIds?: Set<bigint>;
  /**
   * Accounts whose delete quota is used up, with the time (ms) it starts again.
   * No delete is sent for them before that. Kept by the caller between cycles.
   */
  deleteBlockedUntil?: Map<bigint, number>;
  /**
   * Pool videos Bilibili refused to add because they are deleted. Kept by the
   * caller between cycles; a video that leaves the pool is dropped from it.
   */
  deletedVideoAids?: Set<string>;
}

function accountId(account: { uid: string }): bigint | null {
  return /^\d+$/.test(account.uid) ? BigInt(account.uid) : null;
}

function createPacer(
  delay: Delay,
): (action: () => Promise<void>) => Promise<void> {
  let used = false;
  return async (action) => {
    if (used) await delay(MUTATION_DELAY_MS);
    used = true;
    await action();
  };
}

async function reconcileAccount(
  account: WatchLaterAccountContext,
  desiredAids: readonly bigint[],
  snapshot: WatchLaterSnapshot,
  pace: (action: () => Promise<void>) => Promise<void>,
  deadline: number,
  now: () => number,
  phase: "delete" | "add",
  deletedVideoAids: Set<string>,
  shouldContinue?: () => boolean,
  isChangeBlocked?: () => boolean,
  onChangeRefused?: () => void,
  deleteBlockedUntil: Map<bigint, number> = new Map(),
  capacity = WATCH_LATER_CAPACITY,
): Promise<WatchLaterReconciliationResult> {
  const id = BigInt(account.uid);
  const desired = new Set(desiredAids.map(String));
  const deletes =
    (deleteBlockedUntil.get(id) ?? 0) > now()
      ? []
      : [...snapshot.aids].filter((aid) => !desired.has(aid)).map(BigInt);
  // Never above the places left in the list, which matters when videos that
  // should leave it could not be deleted.
  const adds = desiredAids
    .filter((aid) => !snapshot.aids.has(aid.toString()))
    .slice(0, Math.max(0, capacity - snapshot.aids.size));
  let added = 0;
  let deleted = 0;
  const mutate = async (
    action: WatchLaterAction,
    aid: bigint,
  ): Promise<WatchLaterReconciliationResult["reason"] | undefined> => {
    if (now() >= deadline) return "deadline";
    if (shouldContinue && !shouldContinue()) return "stopped";
    if (isChangeBlocked?.()) return "rate_limited";
    let code: number | undefined;
    try {
      await pace(async () => {
        code = await mutateWatchLater(account, aid, action, {
          async beforePost() {
            if (now() >= deadline) return "deadline";
            if (shouldContinue && !shouldContinue()) return "stopped";
            if (isChangeBlocked?.()) return "rate_limited";
            return undefined;
          },
        });
      });
    } catch (error) {
      if (error instanceof WatchLaterMutationPrePostAbortError) {
        return error.reason;
      }
      logger.warn(
        `Watch Later account ${account.uid}: ${action} of av${aid} got no usable answer`,
      );
      return "ambiguous";
    }
    if (code === 0) {
      if (action === "add") {
        added += 1;
      } else {
        deleted += 1;
        snapshot.aids.delete(aid.toString());
      }
      return undefined;
    }
    if (action === "add" && code === VIDEO_DELETED_CODE) {
      deletedVideoAids.add(aid.toString());
      logger.warn(
        `Video av${aid} is deleted on Bilibili (code ${code}); not added to Watch Later`,
      );
      return undefined;
    }
    const refusal = `Watch Later account ${account.uid}: ${action} of av${aid} refused (code ${code})`;
    if (action === "delete" && code === -702) {
      const until =
        (Math.floor(now() / DELETE_QUOTA_WINDOW_MS) + 1) *
        DELETE_QUOTA_WINDOW_MS;
      deleteBlockedUntil.set(id, until);
      logger.warn(
        `${refusal}; no more deletes until ${new Date(until).toISOString()}`,
      );
      return "delete_quota_used";
    }
    logger.warn(refusal);
    if (code === -702) {
      onChangeRefused?.();
      return "rate_limited";
    }
    return code === CAPACITY_BLOCKED_CODE ? "capacity_blocked" : "ambiguous";
  };
  const aids = phase === "delete" ? deletes : adds;
  for (const aid of aids) {
    const reason = await mutate(phase, aid);
    if (reason) return { reason, added, deleted };
  }
  return { reason: "completed", added, deleted };
}

/**
 * Gives each pool video to one account. A video stays on an account that
 * already lists it; new videos, and those above an account's capacity, go in
 * pool order to the account with the most free places. Videos in
 * `deletedVideoAids` are not given out again. `held` counts, for each list, the
 * places taken by videos that cannot be deleted from it now.
 */
export function assignDesiredWatchLaterAids(
  desiredAids: readonly bigint[],
  lists: ReadonlyArray<ReadonlySet<string>>,
  capacity: number,
  deletedVideoAids: ReadonlySet<string>,
  held: readonly number[] = [],
): bigint[][] {
  const accounts = lists.map((list, index) => ({
    list,
    held: held[index] ?? 0,
    assigned: [] as bigint[],
  }));
  const unassigned = new Set(desiredAids);
  // A listed video takes no new place; a new one also needs room beside `held`.
  const assign = (
    aid: bigint,
    candidates: typeof accounts,
    isNew: boolean,
  ): void => {
    let target: bigint[] | undefined;
    let targetLoad = Number.POSITIVE_INFINITY;
    for (const { assigned, held } of candidates) {
      const load = assigned.length + (isNew ? held : 0);
      if (load >= capacity || load >= targetLoad) continue;
      target = assigned;
      targetLoad = load;
    }
    if (!target) return;
    target.push(aid);
    unassigned.delete(aid);
  };
  for (const aid of unassigned) {
    assign(
      aid,
      accounts.filter(({ list }) => list.has(aid.toString())),
      false,
    );
  }
  for (const aid of unassigned) {
    if (!deletedVideoAids.has(aid.toString())) assign(aid, accounts, true);
  }
  return accounts.map(({ assigned }) => assigned);
}

export async function runAutomaticWatchLaterManagement(
  database: WatchLaterDatabase,
  accounts: WatchLaterAccountContext[],
  capacity = WATCH_LATER_CAPACITY,
  options: WatchLaterManagementOptions = {},
): Promise<WatchLaterReconciliationResult[]> {
  const now = options.now ?? Date.now;
  const deadline = now() + CYCLE_DEADLINE_MS;
  let cycleOutcome:
    | "completed"
    | "partial"
    | "no_healthy_accounts"
    | "deadline"
    | "stopped"
    | "internal_failure" = "internal_failure";
  const boundaryOutcome = (): "deadline" | "stopped" | undefined => {
    if (now() >= deadline) return "deadline";
    if (options.shouldContinue && !options.shouldContinue()) return "stopped";
    return undefined;
  };
  try {
    const enabledById = new Map<bigint, WatchLaterAccountContext>();
    for (const account of accounts) {
      const id = accountId(account);
      if (account.enableWatchLater && id !== null) {
        enabledById.set(id, account);
      }
    }
    const enabled = [...enabledById].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const healthy: Array<{
      accountId: bigint;
      account: WatchLaterAccountContext;
      snapshot: WatchLaterSnapshot;
    }> = [];
    for (const [id, account] of enabled) {
      if (options.isAccountRateLimited?.(id)) continue;
      const beforeFetch = boundaryOutcome();
      if (beforeFetch) {
        cycleOutcome = beforeFetch;
        return [];
      }
      let snapshot: WatchLaterSnapshot | null = null;
      try {
        // Try a failed read once more: without this account the others have
        // to hold the most urgent videos, which swaps hundreds and back.
        snapshot =
          (await fetchWatchLaterSnapshot(account.toViewClient)) ??
          (await fetchWatchLaterSnapshot(account.toViewClient));
      } catch (error) {
        if (error instanceof ToViewRateLimitError) {
          options.onAccountRateLimited?.(id);
        }
      }
      const afterFetch = boundaryOutcome();
      if (afterFetch) {
        cycleOutcome = afterFetch;
        return [];
      }
      if (snapshot) options.onListSamples?.(snapshot.samples);
      if (!snapshot || options.isAccountRateLimited?.(id)) continue;
      try {
        await database.syncWatchLaterSnapshot(
          id,
          [...snapshot.aids].map(BigInt),
          snapshot.pidV2Metadata,
          snapshot.tidV2Metadata,
        );
        options.onAccountRecovered?.(id);
        healthy.push({ accountId: id, account, snapshot });
      } catch {}
      const afterSync = boundaryOutcome();
      if (afterSync) {
        cycleOutcome = afterSync;
        return [];
      }
    }
    const afterScan = boundaryOutcome();
    if (afterScan) {
      cycleOutcome = afterScan;
      return [];
    }
    const availableHealthy = healthy.filter(
      ({ accountId }) => !options.isAccountRateLimited?.(accountId),
    );
    watchLaterEnabledAccounts.reset();
    watchLaterEnabledAccounts.set(
      { state: "healthy" },
      availableHealthy.length,
    );
    watchLaterEnabledAccounts.set(
      { state: "unhealthy" },
      enabled.length - availableHealthy.length,
    );
    options.onHealthyAccounts?.(
      new Set(availableHealthy.map((item) => item.accountId)),
    );
    if (availableHealthy.length === 0) {
      cycleOutcome = "no_healthy_accounts";
      return [];
    }
    const beforeSelection = boundaryOutcome();
    if (beforeSelection) {
      cycleOutcome = beforeSelection;
      return [];
    }
    let desiredAids: bigint[];
    try {
      desiredAids = await database.getDesiredWatchLaterSet(
        availableHealthy.length * capacity,
        availableHealthy.flatMap(({ snapshot }) =>
          [...snapshot.aids].map(BigInt),
        ),
      );
    } catch (error) {
      const afterFailedSelection = boundaryOutcome();
      if (afterFailedSelection) {
        cycleOutcome = afterFailedSelection;
        return [];
      }
      throw error;
    }
    const afterSelection = boundaryOutcome();
    if (afterSelection) {
      cycleOutcome = afterSelection;
      return [];
    }
    const deletedVideoAids = options.deletedVideoAids ?? new Set<string>();
    const pool = new Set(desiredAids.map(String));
    for (const aid of deletedVideoAids) {
      if (!pool.has(aid)) deletedVideoAids.delete(aid);
    }
    const deleteBlockedUntil =
      options.deleteBlockedUntil ?? new Map<bigint, number>();
    const assignments = assignDesiredWatchLaterAids(
      desiredAids,
      availableHealthy.map(({ snapshot }) => snapshot.aids),
      capacity,
      deletedVideoAids,
      availableHealthy.map(({ accountId, snapshot }) =>
        (deleteBlockedUntil.get(accountId) ?? 0) > now()
          ? [...snapshot.aids].filter((aid) => !pool.has(aid)).length
          : 0,
      ),
    );
    const delay = options.delay ?? sleep;
    const pace = createPacer(delay);
    const refused = options.refusedChangeAccountIds ?? new Set<bigint>();
    // A failed change ends this cycle's changes on that account only.
    const failed = new Set<bigint>();
    const results: WatchLaterReconciliationResult[] = [];
    let hasAccountFailure = availableHealthy.length < enabled.length;
    for (const phase of ["delete", "add"] as const) {
      for (const [index, item] of availableHealthy.entries()) {
        if (failed.has(item.accountId)) continue;
        const beforeAccountPhase = boundaryOutcome();
        if (beforeAccountPhase) {
          cycleOutcome = beforeAccountPhase;
          return results;
        }
        const result = await reconcileAccount(
          item.account,
          assignments[index] ?? [],
          item.snapshot,
          pace,
          deadline,
          now,
          phase,
          deletedVideoAids,
          options.shouldContinue,
          () =>
            refused.has(item.accountId) ||
            (options.isAccountRateLimited?.(item.accountId) ?? false),
          () => refused.add(item.accountId),
          deleteBlockedUntil,
          capacity,
        );
        results.push(result);
        if (result.reason === "deadline" || result.reason === "stopped") {
          cycleOutcome = result.reason;
          return results;
        }
        if (result.reason !== "completed") {
          hasAccountFailure = true;
          // A used-up delete quota does not stop the account's additions.
          if (result.reason !== "delete_quota_used") failed.add(item.accountId);
        }
      }
    }
    cycleOutcome = hasAccountFailure ? "partial" : "completed";
    return results;
  } finally {
    watchLaterReconciliationsTotal.inc({ outcome: cycleOutcome });
  }
}
