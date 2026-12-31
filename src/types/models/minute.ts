export interface VideoMinuteSample {
  aid: bigint;
  time: Date;
  coin?: number | null;
  favorite?: number | null;
  danmaku?: number | null;
  view?: number | null;
  reply?: number | null;
  share?: number | null;
  like?: number | null;
}

export interface PersistableVideoMinuteSample extends VideoMinuteSample {
  view: number;
}

/** What a sample of a video that is not due is compared with. */
export interface EarlyMinuteSampleBaseline {
  /** Sampling interval in minutes. */
  priority: number;
  neverSampled: boolean;
  /** Latest stored sample. */
  previous: PersistableVideoMinuteSample | null;
}

export interface CompleteVideoMinuteTuple {
  aid: bigint;
  time: Date;
  coin: number;
  favorite: number;
  danmaku: number;
  view: number;
  reply: number;
  share: number;
  like: number;
}

export interface DailyCollectionCandidate {
  aid: bigint;
  latestDailyDelta: number | null;
  weeklyAvgDailyDelta: number | null;
  priority: number;
  lastDailyRecordDate: Date | null;
  lastView: number | null;
}

export interface ProcessedVideoCollectionInput {
  aid: bigint;
  pubdate?: number | null;
  ctime?: number | null;
  tidV2?: number | null;
  labelContentType?: string | null;
  labelOrigin?: string | null;
  labeledBy?: string | null;
  isDeleted?: boolean | null;
  isFiltered?: boolean | null;
}
