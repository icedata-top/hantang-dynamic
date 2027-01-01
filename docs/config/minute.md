# Adaptive Minute Collection Configuration

`[minute]` controls adaptive minute-level video collection. It is disabled by
default.

```toml
[minute]
enabled = false
claim_batch_size = 50
batch_size = 50
target_delta_per_sample = 100
target_delta_lower = 50
target_delta_upper = 200
min_positive_priority = 1
max_positive_priority = 720
bootstrap_priority = 10
bootstrap_ttl_hours = 55
processed_backfill_new_video_age_days = 7
collection_business_timezone = "Asia/Shanghai"
```

## Enabling the collector

Set `enabled = true`:

```toml
[minute]
enabled = true
```

or set the environment variable when `config.toml` does not override it:

```powershell
$env:MINUTE_ENABLED = "true"
pnpm dev
```

The process starts `MinuteHandler` only when this flag is true.

## Collection path

Adaptive minute collection uses these tables and functions:

1. `video_collection_state` stores per-video collection state, priority, and
   next due time.
2. `MinuteHandler` selects due rows from `video_collection_state`, samples
   video stats, and inserts `video_minute`.
3. The `video_minute` trigger updates `video_collection_state` after successful
   inserts.

`video_collection_state` is the center of scheduling state. It does not fetch
videos by itself. Due-row selection happens when the minute handler ticks.

## Watch Later convergence

Minute sampling and the first Watch Later reconciliation start independently.
The supported topology is one running application client for each database.
That client may load multiple Bilibili accounts.

Every reconciliation cycle starts with a snapshot-health scan of all enabled
accounts. A snapshot is healthy only when the To View response is complete and
valid and contains at most 1,000 items. Healthy snapshots update the observed
account membership and available `pid_v2` metadata before the healthy account
set is published to minute sampling. Until then sampling uses the lists of the
previous scan; after a failed cycle, and before the first scan, it uses none. A
listed video's `tid_v2` is filled from the response only while the stored value
is missing or 0; a stored non-zero `tid_v2` is kept.

The client assigns at most 980 target videos to each healthy account, leaving 20
Watch Later slots free. A target video stays on the healthy account whose list
already holds it; if several do, one keeps it. New target videos, and those
above an account's 980, go to the account with the most free places.

The target is two fifths the newest videos and three fifths those with the
shortest sampling interval among the others, videos at 60 minutes or less before
all slower ones. A video that a healthy account already lists leaves only for a
clearly more urgent one: in the newest part it is ranked as if it were half as
old, at 60 minutes or less as if its interval were half, and above 60 minutes an
unlisted video has to be 8 times as urgent. A listed video is compared every
75 s, so its interval follows the night slowdown at once, while an unlisted one
keeps its last interval until its next sample. Bilibili allows an account only
about 1,000 deletes in each of the two 12-hour windows that start at 00:00 and
12:00 UTC.

A list that cannot be read is read once more in the same scan. An account left
out of a cycle leaves half as many places, so the other account takes over the
most urgent videos and gives them back afterwards, about 700 deletes.

Reconciliation first deletes items not assigned to the account from all healthy
accounts, then adds target items. Each item is mutated with its own POST, with
at least one second between POST attempts across all accounts in the cycle. A
refused or unanswered change stops further changes on that account for the
cycle, while the other accounts continue; the log line names the account, the
action and the AID. A delete answered `-702` is the used-up quota: no further
delete is sent for that account until the next 00:00 or 12:00 UTC, while it still
takes additions into free places and new videos go to accounts that can make
room. This is logged once, does not count as a failed request, and is forgotten
on restart. A `90003` answer to an add (video deleted) skips
only that video: its AID is logged as a warning, and it is not tried again until
it has left the target set and returned, or the application restarts. A shutdown
request or the cycle deadline stops the whole cycle. The next cycle starts
approximately 15 minutes after the previous cycle began and obtains new
snapshots.

Daily inserts also refresh state through the `video_daily` trigger. This updates
priority and due time; it does not insert minute samples directly. While it
has neither a daily nor a weekly gain figure for a video that is being sampled,
it leaves priority and due time unchanged, unless it disables the video. A
measured gain of zero is a gain figure. A video with no view count for the
current business date, because its row is missing or has none, is measured from
yesterday's row, against the rows one and seven days before it, so rows that
arrive after the date change still count.
`last_daily_record_date` holds the date of the row used.

When authoritative video detail handling confirms deletion or unavailability,
an existing active row is made inactive with `priority = -1` and no next due
time. Positive-priority minute and Watch Later selection queries exclude it.

A due video that does not wait for a list is sent once through the existing
favorite-resource path in `batch_size` chunks. Watch Later assignment and
reconciliation state do not remove AIDs from that fallback. If a To View read
fails, the due AIDs of that call use the fallback and the account is removed
from the list reads until the next snapshot-health scan. A `-702` answer to a
list read removes that account for the current reconciliation cycle. The next
15-minute cycle retries it. A repeated `-702` then starts a 30-minute cooldown
that skips intervening cycles. A later successful snapshot-health scan clears
the rate-limit state and restores the account. A `-702` answer to a list change
never does this: after an addition it stops changes on that account until the
next cycle, after a delete only its deletes until the quota starts again. Its
list is still read and sampled. In the live
favorite response, `cnt_info` supplies `collect`, `play`, `danmaku`, and
`reply`; `play` is required for a usable sample. The AID and supplied counters
may be JSON numbers or decimal strings and are normalized exactly. Optional
counters that are not supplied remain absent and are persisted as `NULL`,
rather than as zero. Any supplied malformed counter makes the tuple invalid and
retryable. A missing item or invalid tuple leaves the AID failed for
rescheduling and increments
`bili_tracker_minute_fallback_response_misses_total` with one bounded reason:
`api_failure`, `invalid_response`, `missing_response_item`, or
`invalid_response_item`.

## Interval after a sample

The priority is the sampling interval in minutes. The `video_minute` trigger
recalculates it from the view gain since the previous stored sample; suppressed
samples do not change it. The calculated interval is the one in which the video
would gain `target_delta_per_sample` views at that rate, within
`min_positive_priority`..`max_positive_priority`.

- A sample can at most halve or double the current interval.
- The interval is then limited to twice the interval calculated from the latest
  daily gain, or to twice `max_positive_priority` when there is no daily gain.
  This limit applies even when it is less than half the current interval.
- A sample without a view gain leaves the interval unchanged.
- A row at priority `0` or `-2` starts being sampled again only when the gain is
  more than `target_delta_upper`. It takes the calculated interval, subject to
  the daily limit.
- A row at `-1` stays disabled.

The next daily refresh replaces the result with the priority from the daily
data.

## List reads

The Watch Later lists of all enabled accounts are read together every 75
seconds, which is how often Bilibili renews view counts, at the shared times of
interval `1` (see [below](#shared-departure-at-interval-1)). An account that is
not healthy is left out. Nothing else triggers a read except the snapshot-health
scan of each reconciliation cycle.

Every video in every read, the scan's included, is compared with its latest
stored sample, whether it is due or not, and stored by the rule every sample
follows: the views reach another hundred, rise by more than 50, or a counter
changed and 15 minutes have passed. Videos marked deleted and videos without a
collection state are left out. A stored row changes the interval as after any
stored sample. A video that is not due and not stored is left as it was.

A due video on a list waits for the next read. It goes to the batch API
instead when

- it is on no healthy list, or
- it was due less than 75 seconds after its last sample and off the shared
  schedule, as a video close to a view gate is.

A list that turns out not to hold a due video sends it to the batch API in the
same pass.

## Shared departure at interval 1

Bilibili updates view counters about every 75 seconds, so a video at interval
`1` is sampled every 75 seconds. All of these videos fall due at the same times,
whatever second their last sample was taken in. A video close to a view gate can
fall due earlier; after that sample it returns to the shared times.

Due videos for the batch API normally wait up to 30 seconds to fill a batch.
When a video at interval `1` or close to a view gate is among them, they are all
sampled at once, in batches of up to `claim_batch_size` videos. Those on a Watch
Later list are sampled when the lists are read (see [List reads](#list-reads)),
which includes each of these shared times.

## Fields

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `MINUTE_ENABLED` | `false` | Start the minute handler. |
| `claim_batch_size` | `MINUTE_CLAIM_BATCH_SIZE` | `50` | Max due state rows selected per tick. |
| `batch_size` | `MINUTE_BATCH_SIZE` | `50` | Max AIDs sampled per stats API batch. |
| `target_delta_per_sample` | `MINUTE_TARGET_DELTA_PER_SAMPLE` | `100` | Target view delta per sample. |
| `target_delta_lower` | `MINUTE_TARGET_DELTA_LOWER` | `50` | Lower clamp for target delta. |
| `target_delta_upper` | `MINUTE_TARGET_DELTA_UPPER` | `200` | Upper clamp for target delta. |
| `min_positive_priority` | `MINUTE_MIN_POSITIVE_PRIORITY` | `1` | Minimum positive interval in minutes. |
| `max_positive_priority` | `MINUTE_MAX_POSITIVE_PRIORITY` | `720` | Maximum positive interval in minutes. |
| `bootstrap_priority` | `MINUTE_BOOTSTRAP_PRIORITY` | `10` | Initial interval for newly tracked videos. |
| `bootstrap_ttl_hours` | `MINUTE_BOOTSTRAP_TTL_HOURS` | `55` | Maximum bootstrap window, at most 55. It ends earlier once a daily or weekly gain is known. |
| `processed_backfill_new_video_age_days` | `MINUTE_PROCESSED_BACKFILL_NEW_VIDEO_AGE_DAYS` | `7` | Age cutoff for processed-video bootstrap. |
| `collection_business_timezone` | `MINUTE_COLLECTION_BUSINESS_TIMEZONE` | `Asia/Shanghai` | Business date timezone for daily refresh. |

`target_delta_per_sample` is clamped into the
`target_delta_lower`..`target_delta_upper` range after parsing.
`MINUTE_ENABLED` accepts `1`, `true`, `yes`, and `on` as true values.

## Bootstrap eligibility

Bootstrap eligibility is configured under `[whitelist.minute_bootstrap]`:

```toml
[whitelist.minute_bootstrap]
label_content_types = ["vocaloid", "maybe_vocaloid"]
label_origin = "rule"
label_writers = ["classification_apply", "classification_trigger"]
tid_v2 = [2022, 2061, 4215]
```

| TOML key | Environment variable | Default | Effect |
| --- | --- | --- | --- |
| `label_content_types` | `MINUTE_BOOTSTRAP_LABEL_CONTENT_TYPES` | `["vocaloid", "maybe_vocaloid"]` | Eligible formal label types. |
| `label_origin` | `MINUTE_BOOTSTRAP_LABEL_ORIGIN` | `rule` | Required label origin. |
| `label_writers` | `MINUTE_BOOTSTRAP_LABEL_WRITERS` | `["classification_apply", "classification_trigger"]` | Eligible label writers. |
| `tid_v2` | `MINUTE_BOOTSTRAP_TID_V2_ALLOWLIST` | `[2022, 2061, 4215]` | **Deprecated.** Only seeds `collection_whitelist` when `init-schema` first creates it. Edit that table instead. |

On startup, the app automatically moves these former TOML keys in `config.toml`
to their current locations:

| Former TOML key | Current TOML key |
| --- | --- |
| `minute.bootstrap_label_content_types` | `whitelist.minute_bootstrap.label_content_types` |
| `minute.bootstrap_label_origin` | `whitelist.minute_bootstrap.label_origin` |
| `minute.bootstrap_label_writers` | `whitelist.minute_bootstrap.label_writers` |
| `minute.bootstrap_tid_v2_allowlist` | `whitelist.minute_bootstrap.tid_v2` |

Existing environment variable names remain valid.

Without a formal label, whether a video is minute-monitored is decided by the
database-resident `collection_whitelist`, not by TOML: a video qualifies when
its `tid_v2` or its `pid_v2` is listed, and the legacy tid (`tid_v1`) stands in
until either of those is known. A database trigger on `processed_videos`
applies it, including pulling non-whitelisted videos back out, except videos
added by hand. See [Monitoring whitelist](database.md#monitoring-whitelist).

`label_content_types`, `label_origin`, `label_writers` and the
`[minute]` bootstrap settings are still baked into the stored SQL function
defaults. After changing them, run `pnpm init-schema` against the database and
restart the application. Without schema initialization, the trigger keeps using
the previously installed values.

## Metrics

The minute and Watch Later metrics use bounded outcome labels:

- `bili_tracker_minute_samples_total{outcome="persisted"}` counts valid
  observations inserted into `video_minute`.
- `bili_tracker_minute_samples_total{outcome="listed"}` counts rows inserted from
  Watch Later reads for videos that were not due.
- `bili_tracker_minute_samples_total{outcome="suppressed"}` counts valid
  observations omitted from sparse minute history while the latest observation
  and scheduling state are advanced.
- `bili_tracker_minute_samples_total{outcome="failed"}` counts requested AIDs
  without a usable observation, or AIDs whose batch could not be persisted.
- `bili_tracker_watch_later_reconciliations_total` records one final result per
  cycle. Its outcomes are `completed`, `partial`, `no_healthy_accounts`,
  `deadline`, `stopped`, and `internal_failure`.
- `bili_tracker_watch_later_mutations_total` counts per-item POST attempts by
  `action` (`add` or `delete`) and `outcome` (`succeeded`,
  `capacity_blocked`, `failed`, or `ambiguous`).
- `bili_tracker_watch_later_enabled_accounts` reports `healthy` and `unhealthy`
  enabled account counts from the latest completed snapshot-health scan.
- `bili_tracker_minute_fallback_response_misses_total` counts fallback misses
  using the reasons listed above.

## Quick checks

Check whether the handler can select due rows:

```sql
SELECT count(*) AS due_state_rows
FROM video_collection_state
WHERE priority > 0
  AND next_minute_due_at IS NOT NULL
  AND next_minute_due_at <= now();
```

Check recent minute writes:

```sql
SELECT aid, max("time") AS latest_minute_sample, count(*) AS sample_count
FROM video_minute
WHERE "time" >= now() - interval '6 hours'
GROUP BY aid
ORDER BY latest_minute_sample DESC
LIMIT 50;
```

If state rows are due but no minute samples are written, confirm that
`enabled = true` is active in the running process and that schema
initialization has installed the due-row selection function.
