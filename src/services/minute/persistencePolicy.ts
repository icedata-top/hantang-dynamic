import type {
  EarlyMinuteSampleBaseline,
  PersistableVideoMinuteSample,
} from "../../types/models/minute";
import {
  calculateMinutePriority,
  type PriorityPolicyOptions,
} from "./priorityPolicy";

const HUNDRED_BUCKET_SIZE = 100;
const VIEW_DELTA_THRESHOLD = 50;
const COUNTER_CHANGE_INTERVAL_MS = 15 * 60 * 1000;
/**
 * Bilibili refreshes view counters about every 75 s. Over a shorter span one
 * refresh looks like fast growth.
 */
const MIN_GROWTH_SPAN_MS = 75 * 1000;

function hasAnyCounterChange(
  previous: PersistableVideoMinuteSample,
  sample: PersistableVideoMinuteSample,
): boolean {
  const counters = [
    "coin",
    "favorite",
    "danmaku",
    "view",
    "reply",
    "share",
    "like",
  ] as const;
  return counters.some((counter) => {
    const current = sample[counter];
    return (
      current !== undefined && current !== null && current !== previous[counter]
    );
  });
}

/** A sample without a prior stored tuple is the initial persisted tuple. */
export function shouldPersistMinuteSample(
  previous: PersistableVideoMinuteSample | null,
  sample: PersistableVideoMinuteSample,
): boolean {
  if (previous === null) return true;

  const currentBucket = Math.floor(sample.view / HUNDRED_BUCKET_SIZE);
  const previousBucket = Math.floor(previous.view / HUNDRED_BUCKET_SIZE);
  if (currentBucket !== previousBucket) return true;

  if (sample.view - previous.view > VIEW_DELTA_THRESHOLD) return true;

  return (
    sample.time.getTime() - previous.time.getTime() >=
      COUNTER_CHANGE_INTERVAL_MS && hasAnyCounterChange(previous, sample)
  );
}

/**
 * Whether to store a sample of a video that is not due: its first one, or one
 * whose gain since the latest stored sample asks for half its interval or less.
 */
export function shouldPersistEarlyMinuteSample(
  baseline: EarlyMinuteSampleBaseline,
  sample: PersistableVideoMinuteSample,
  options: PriorityPolicyOptions,
): boolean {
  const { previous } = baseline;
  if (!shouldPersistMinuteSample(previous, sample)) return false;
  if (baseline.neverSampled || previous === null) return true;

  const spanMs = sample.time.getTime() - previous.time.getTime();
  const gain = sample.view - previous.view;
  if (spanMs < MIN_GROWTH_SPAN_MS || gain <= 0) return false;
  const wanted = calculateMinutePriority((gain * 86_400_000) / spanMs, options);
  return wanted * 2 <= baseline.priority;
}
