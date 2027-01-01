# Changelog

## Unreleased

Moves the monitoring whitelist into the database and lets a trigger, not
application code, decide which videos are minute-monitored.

Upgrade notes:

- Run `pnpm init-schema` before starting this version. It creates
  `collection_whitelist` and installs the `processed_videos` trigger; the
  application reads that table at runtime. It does not re-evaluate videos that
  are already stored.
- `whitelist.minute_bootstrap.tid_v2` and `whitelist.recommendation.pid_v2`
  (and their environment variables) now only seed `collection_whitelist` the
  first time it is created. Edit the table afterwards. See
  `docs/config/database.md`.
- `pnpm init-schema` adds `video_collection_gate_crossings.previous_at`. Then
  run `scripts/fix-gate-crossing-times.sql` once: it rewrites the stored
  crossings from the minute history, deletes those whose time cannot be known,
  and keeps the old rows. See `docs/config/database.md`.
- The trigger only reacts to future changes. Stored videos are not
  re-evaluated by the upgrade. To apply the rules to them, first run the
  read-only dry run (`pnpm reevaluate-collection --active-only`, or another
  explicit aid range), review its report, and then apply the reviewed ranges
  in batches with `--apply --pre-image <file>`. Do not call
  `fn_reevaluate_collection_whitelist()` without arguments: that evaluates
  every stored video in one statement and one transaction.

Changes:

- Records a view gate crossing only between two minute samples, one below the
  gate and one at or above it, and stores the time of both. A first sample and
  the daily refresh record none. A jump over several gates records each of them.
- Adds `processed_videos.always_admit` for videos admitted by hand: the content
  rules never reject them again. See `docs/config/database.md`.
- Swaps far fewer videos between the Watch Later lists at night: videos sampled
  every 60 minutes or less are listed first, and above 60 minutes an unlisted
  video has to be 8 times as urgent to replace a listed one.
- Reads a Watch Later list once more when it cannot be read. One failed read
  swapped several hundred videos to the other account and back.
- Treats an HTTP 412 answer to a logged-in account as risk control, like `-352`.
  Subtitle jobs then pause that account and go on with the next one instead of
  failing three times with `[object Object]`, and the tracker pauses instead of
  retrying at once.
- Waits `api_wait_time` between the part requests of one subtitle job, so a video
  with hundreds of parts no longer sends them as one burst.
- Records a failed subtitle request with its status and code.
- Reads the Watch Later lists together every 75 s, when videos at interval 1
  fall due, instead of once for every due batch. Due videos on a list wait for
  the next read; the batch API samples the rest.
- Compares every video of every list read with its latest stored sample and
  stores it by the usual rule, due or not. Before, only due videos were kept.
  These rows are counted as
  `bili_tracker_minute_samples_total{outcome="listed"}`.
- Changes Watch Later lists far less often: a video already listed is ranked as if
  its sampling interval, or among the newest videos its age, were half, so it
  leaves only for a clearly more urgent one. Videos sampled often and new ones
  still get in at the next cycle. The newest videos are now picked first and the
  shortest intervals from the rest, so a listed video that slows down is not
  swapped for an older one from the newest part.
- A `-702` on a Watch Later delete now means that the account's delete quota is
  used up. No further delete is sent for that account until the next 00:00 or
  12:00 UTC; additions into free places, reading and sampling go on. It is logged
  once and no longer counts towards the endpoint error-rate alert.
- A refused Watch Later change, such as `-702` on a delete, now stops only further
  changes to that account's list for the cycle, and the log names the account,
  action and video. Previously a failed delete ended the whole cycle for every
  account, and a `-702` change also stopped sampling from that account's list.
- Fixes a deadlock between the Watch Later membership update and minute sample
  writes that lost a batch of samples. The update now locks rows in AID order and
  rewrites only those whose membership changed.
- Answers that say content is gone or that the caller handles no longer count as
  failed requests in `api_requests_total` or the endpoint error-rate alert: a
  deleted video (`90003`) or a full list (`90001`) on a Watch Later change, deleted
  content behind a dynamic (`MISS_*_DATA`) and the end of the dynamic feed
  (`4101133`). The Watch Later codes are no longer logged as `API Error`. Login,
  risk-control, rate-limit, network and unknown errors still count.
- Marks a video deleted on a 404 only when its page list is gone too. Logged-out
  lookups also answer 404 for some videos that exist; those are no longer locked
  out of sampling, and `/repair` or the daily recheck removes their mark.
- Keeps a Watch Later video on the account that already lists it. Previously one new
  video could move most of the others between accounts, so with two or more accounts
  the lists never filled. A video that Bilibili reports as deleted (`90003`) is now
  skipped and named in the log instead of stopping that account's additions for the
  cycle.
- Makes the Watch Later selection much lighter on the database: the newest videos
  are read through the `(is_filtered, pubdate DESC)` index instead of sorting every
  approved video. Videos without a publish date no longer fill that part of the pool.
- A video is monitored when its `tid_v2` is whitelisted. A `tid_v2` of 0 or
  NULL means unknown. A monitored video with a known `tid_v2` that is not
  whitelisted is pulled out of monitoring, and is brought back only if the
  whitelist later admits it. `pid_v2` no longer decides monitoring; the
  `pid_v2` list only pre-selects which related-video cards get their details
  fetched.
- Adds a `tid_v1` whitelist for the legacy tid (`type_id`), which is always
  present but less reliable. It decides only while `tid_v2` is unknown; once a
  non-zero `tid_v2` arrives, v2 decides alone. A v1 mismatch never removes a
  video.
- The `tid_v1` list is seeded from `whitelist.video.type_ids` the first time
  `collection_whitelist` is created, alongside the `tid_v2` and `pid_v2` seeds.
  Changing that key later does not change the list; edit the table instead.
- The default `tid_v2` seed is `[2022, 2061, 4215]`.
- A complete formal label (`label_content_type`, `label_origin` and
  `labeled_by`, when an external classifier adds those columns) comes before
  the whitelist: a passing label admits or keeps a video, a failing one demotes
  it. A partial label counts as no label.
- Videos added to `video_collection_state` by hand are marked `manual` and are
  never pulled out by the whitelist.
- Rows written before monitoring sources were recorded (no source), rows
  created by the daily refresh (`daily`) and rows added by hand (`manual`) are
  protected from automatic changes: a `tid_v2` mismatch does not pull out rows
  with no source or `daily`, and a failing label does not demote any of the
  three. The trigger and re-evaluation report these as
  `pull_out_blocked_protected` and `label_demotion_blocked_protected`.
  Deleted or filtered-out videos are still disabled.
- Adds `pnpm reevaluate-collection`, which re-evaluates stored videos only in
  an explicit aid range (`--from-aid`/`--to-aid`, `--aids-file`,
  `--active-only` or `--all`) and refuses to run without one. By default it is
  a read-only dry run that takes the whitelist values as arguments and also
  works on a database that has not been upgraded yet. `--apply` writes one
  batch per transaction, saves each batch's state rows to a pre-image file
  first, and prints the aid to resume from; `--restore <file> --apply` puts the
  saved rows back. `--allow-pull-legacy` and `--allow-label-demotion` release
  the protection for the evaluated rows only.
- Adds `fn_reevaluate_collection_whitelist(p_aids)`, which applies the rules to
  the given stored videos on demand and is what `--apply` calls. It reads each
  video again right before evaluating it, so a change committed during a long
  call is not overwritten with older values, and reports admissions of videos
  that had no state row with the prefix `new_`.
- A fetch that omits `tid_v2` now keeps the stored value instead of overwriting
  it with NULL, matching `pid_v2`.
- A fetch that reports `tid_v2` as 0 no longer overwrites a stored non-zero
  `tid_v2`; a non-zero value still replaces the stored one, and 0 is still
  recorded for a video with no stored value.
- The Watch Later snapshot also stores the `tid_v2` it reports for listed
  videos, but only where the stored value is missing or 0.
- The related-video `pid_v2` whitelist is read from the database for each
  collection run, so edits apply without a restart.
- Keeps sampling a new video after its first daily row: the daily refresh leaves
  priority and due time unchanged until it can compute a daily or weekly gain. The
  trial may last up to 55 hours, the new default of `bootstrap_ttl_hours`; raise it
  in `config.toml` if it is set there, and re-run `pnpm init-schema`.
- Limits each sample's change of the sampling interval to a factor of two, and to
  at most twice the interval of the daily gain. Previously one sample with a low
  gain could move a video straight to a 12-hour interval. Re-run
  `pnpm init-schema`.
- Samples all videos at interval 1 together every 75 seconds, in as few requests
  as `claim_batch_size` allows. Previously their due times drifted apart and some
  waited up to 30 seconds for a batch to fill. A video close to a view gate is
  still sampled earlier. Re-run `pnpm init-schema`.
- Fixes the minute handler sometimes sleeping past a due time when its timer fired
  just before it, which delayed sampling by up to 60 seconds.
- Adds `processing.filtering.content_blacklist_unless_singer_named` (environment
  variable `CONTENT_BLACK_LIST_UNLESS_SINGER_NAMED`, empty by default). Its keywords
  reject a video in the title or tags, and in the description only when no virtual
  singer is named. To accept virtual singers' covers that credit a human original,
  move `人声本家` from `content_blacklist` to this list.
- Lifts the deleted mark when a refetch finds the video public and passing the
  rules, so it can be sampled again. While minute sampling is enabled, the service
  also refetches the marked videos whose daily view count still rose, every day at
  04:00 UTC.
- Adds `processing.filtering.trace_required_tid_v2` and
  `trace_required_type_ids` (environment variables `TRACE_REQUIRED_TID_V2_LIST`
  and `TRACE_REQUIRED_TYPE_ID_LIST`, both empty by default). In the listed zones,
  a video is rejected at intake when its title, tags, description and matched
  songs show nothing about a virtual singer. `tid_v2` decides the zone;
  `type_id` is used only when it is missing or 0. Videos already stored are not
  re-evaluated unless they are refetched. The export rule is unchanged.
- Makes the daily refresh of sampling priorities faster, with the same results.
  Its time grew with the square of the batch size, and the rows it was updating
  stayed locked meanwhile, which held up minute sampling. Re-run
  `pnpm init-schema` to install it.
- Commits the `video_daily` copy every 5,000 rows instead of 50,000, so minute
  sampling waits less for the videos that are being refreshed. Re-run
  `pnpm init-schema` to install the updated job.
- Warns when the daily refresh of sampling priorities reaches too few videos.
  While minute sampling is enabled, the service checks at 04:00 UTC and sends a
  warning when fewer than 90% of the videos refreshed in the last 7 days were
  refreshed from the current date's row, or when there are none to count.
- Runs the `video_daily` copy from MySQL every hour from 02:30 to 22:30 UTC
  instead of once a day at 21:30, so videos the crawler writes after a run get
  their sampling priority from the next one. Only the runs from 02:30 to 11:30
  UTC empty the MySQL table; the later ones overlap the crawl and only copy.
- Refreshes the sampling priority from yesterday's daily row when a video has
  none for today. Previously rows that arrived after midnight in Beijing (16:00
  UTC) were stored but did not change the priority. `last_daily_record_date` is the
  date of the row used. Re-run `pnpm init-schema` to install both changes.
- Resumes collection for a rejected video that passes when it is stored again.
  Previously it was stored as passed but kept priority -1, so it was never
  collected. Storing it now resets -1 to 0 in the same transaction, for single
  videos and batches. Deleted videos stay disabled and other priorities are not
  changed. Videos that an earlier version already stored as passed keep -1.
- Keeps the saved feed position when the database fails, as for requests that
  get no answer, so the next cycle reads the same posts again. This covers a
  video dropped after its retries and a post that could not be saved, when the
  database is unreachable, shutting down or recovering, out of connections,
  disk space or memory, or reports an I/O error or a deadlock. Errors that would
  happen again, such as bad data, are logged and the position moves on as before.
  Recommended videos of an already stored video are still not asked for again.
- Writes to the MySQL table only videos whose title, tags, description and zone
  show that they are about vocal synthesis, and uncertain ones. A video is in the
  VOCALOID zone when its `tid_v2` is 2022; `type_id` 30 decides only when
  `tid_v2` is missing or 0. This covers every export: after a fetch or a retry,
  from `--import` and in the catch-up below. Rejected videos are still stored in
  PostgreSQL and notified as before, and rows already in MySQL are not changed.
- No longer writes instrumental performances of vocal-synth songs or AI voice
  conversion covers to the MySQL table, even when they name a voicebank. They are
  still stored in PostgreSQL and notified, and rows already in MySQL are not
  changed. Keyword tests decide, so a few sung videos are left out too.
- Recognizes TuneLab as a singing-synthesis editor, like the other engines, in
  the virtual-singer trace check and in the rules for the MySQL table. Only the
  solid spelling counts, not "Tune Lab". The type check is unchanged.
- Adds `whitelist.video.tid_v2` (environment variable `TID_V2_WHITE_LIST`,
  default empty). A video whose `tid_v2` is listed passes the type check even
  when its type is not in `whitelist.video.type_ids`. Listed types pass as
  before, and content keywords, copyright and the blacklist are unchanged.
  Videos already stored are not re-evaluated.
- Exports videos that passed the filter but never reached the MySQL table.
  Every hour and at startup, the service writes up to 2,000 such videos stored
  between 7 days and 2 hours ago. Previously a video was lost to the export
  when it came from the recommendation refresh or the retrospective scan, when a
  restart or an error interrupted its page, or when the MySQL write failed.
- Closes the MySQL connection when an export fails, and gives up on a statement
  that gets no answer within 60 seconds instead of blocking the tracker.

## 5.10.3

Keeps tracking and subtitle fetching able to recover when requests go
unanswered or Bilibili's risk control refuses them, and keeps cookies out of the
API error log.

- Re-sends a request that gets no HTTP answer (timeout, connection error, HTTP
  524) at most `api_retry_times` times, then logs a warning and fails it.
  Previously a proxy outage left calls retrying silently forever. A fetch cycle
  that dropped videos this way keeps the saved feed position and walks the feed
  again.
- No longer repeats a video detail lookup directly with the logged-in client
  when the API proxy gives no answer. HTTP error answers from the proxy still
  fall back to the direct request.
- When risk control (`-352`) refuses a tracker, pauses it for 4 hours, then 24
  hours between further retries until a run succeeds, instead of stopping it. A
  logged-out or expired account still stops its tracker.
- Pauses a subtitle account refused by risk control on the same schedule instead
  of disabling it, and retries the job with the next available account. While no
  account is available, pending jobs are left alone rather than marked failed.
- Looks up the original of a forwarded post through `dynamic_proxy_url`, or
  `api_proxy_url` when that is unset, with the current cookies of the account
  whose tracker found it. A refusal (`-352`, `-101` or `4100000`) pauses only
  these lookups, for 4 hours and then 24 hours per further refusal until one
  succeeds; trackers keep running and leave those forwards unresolved.
- Leaves the request config, including cookies, out of the error-level log line
  for an unexpected API code. Debug output and notifications still contain it,
  so treat them as sensitive.
- Refreshes locked dependencies within their existing ranges, including axios
  1.21.1, nodemailer 10.6.1 and tough-cookie 6.1.0.

## 5.10.2

Stops minute sampling from requesting deleted videos forever and puts videos
back into Watch Later when they were dropped from it.

- When the favorite fallback answers but omits a requested video, checks the
  video's detail in the background. A video Bilibili reports as deleted (404) or
  unavailable (62002, 62004, 62012) is marked deleted and its collection state
  disabled, so it is no longer sampled. Previously it was requested again every
  sampling interval and logged a "missed" warning each time.
- Adds a video that still exists back to its Watch Later account when that
  account's complete To View list no longer contains it. Videos assigned to no
  account, and accounts whose list could not be read, are never deleted or
  re-added on that basis.
- Skips the check when the favorite request itself fails, runs it off the
  sampling loop, and repeats it for the same video at most every ten minutes.

## 5.10.1

Fixes duplicate account loading when a cookie file is configured twice.

- Loads each cookie file once even when `cookie_files` lists it under different
  spellings of the same path (for example `.cookies.a.txt` and
  `./.cookies.a.txt`). Previously the account got two trackers, two
  cookie-refresh loops, and one shared `state_<uid>.json`, and the competing
  refresh loops could invalidate each other's rotated refresh token.
- Keeps a single context per uid when different cookie files belong to the
  same account, and logs a warning for each ignored duplicate. Watch Later
  sampling stays enabled if any duplicate entry enabled it.

## 5.10.0

Refreshes Bilibili login cookies automatically, adds QR login onboarding,
hardens cookie-file handling, and reworks the `video_daily` MySQL backfill and
nightly sync.

Upgrade notes:

- `--backfill-video-daily` no longer accepts `--batch-size`; it fails with a
  message pointing to `--aid-batch-size` (distinct aids per batch, default
  5000).
- The nightly `sync_video_daily_from_mysql` job now empties the
  `mysql_video_daily` foreign table after a verified copy. It needs `mysql_fdw`
  with `TRUNCATE` support (PostgreSQL 14+) and a MySQL user that may empty the
  table. Re-run `pnpm init-schema` to install the updated job. See
  `docs/config/database.md`.
- API error logs and notifications are no longer redacted, so they can contain
  the request config, including cookies. Treat them as sensitive.

Changes:

- Refreshes Bilibili cookies through the official passport flow every six hours
  for accounts that have a `<cookie file>.refresh_token` sidecar holding the
  browser `ac_time_value`. New cookies and the rotated token are written back,
  and the old token is confirmed only after they are persisted. Accounts
  without the sidecar behave as before.
- Adds `pnpm login-qr [account]`, which signs in by scanning a QR code with the
  Bilibili app, writes the cookie file and refresh-token sidecar together, and
  adds the cookie file to `config.toml` (`--no-config` skips that edit).
- Keeps authentication cookies session-scoped on every Bilibili host so
  tough-cookie cannot purge them mid-run when a stale expiry passes.
- Trusts the expiry embedded in the `SESSDATA` token over the cookie-file
  column, fails account loading with a clear error when it has expired, warns
  about missing or expired authentication cookies, and refuses to overwrite a
  cookie file with a jar that lost them. An invalid global cookie file no longer
  stops startup.
- Disables an account's authenticated tasks and notifies once when Bilibili
  reports the account as not logged in.
- Treats `MISS_*_DATA` responses as deleted or private content instead of
  retrying them, remembers unresolvable forward IDs so they are warned about
  once, and includes failure reasons in API endpoint error alerts.
- Backfills `video_daily` through the existing MySQL foreign server in complete
  aid batches, cleaning only fully copied historical dates. `--keep-source`
  retains the MySQL rows, and the backfill waits on the shared advisory lock
  and logs the duration of failed phases.
- Makes the daily `video_daily` cron job insert-only, since source history is
  append-only.

## 5.9.1

Upgrades to TypeScript 7 while keeping the bundled output unchanged.

- Compiles sources with `tsc` before running ncc. TypeScript 7.0 does not ship
  the compiler API ncc needs, so ncc now bundles the emitted JavaScript; this
  can be reverted to a single-step build once TypeScript 7.1 exposes the API.
- Moves intermediate compiler output to `.build` and adds a `typecheck` script.

## 5.9.0

Hardens dynamic feed traversal and notification delivery, refreshes the
dependency stack, and moves packaged executables to Node 24.

- Logs the 1-based page and cursor while scanning the dynamic feed and includes
  the failing page in API error notifications.
- Retries a feed page that returns `4101133` once, then ends the traversal
  without error so the frontier advances to the newest processed dynamic.
- Bounds every Bilibili request with a 30-second timeout and warns every 60
  seconds while a feed page is still processing.
- Sends Telegram messages longer than the text limit as a full `.txt` attachment,
  falling back to split messages instead of truncating diagnostics.
- Upgrades axios, csv-parse, nodemailer, pg, smol-toml, zod, Biome, ncc, pkg, and
  tsx. TypeScript stays on 6.x because ncc's bundled loader does not support the
  TypeScript 7 API yet.
- Replaces the deprecated `prom-client` with its successor
  `@prometheus-io/client`.
- Packages executables with Node 24 base binaries. pkg no longer publishes Node
  20 builds, and the updated dependencies require Node 22 or newer.
- Normalizes parsed TOML back to plain objects so config handling and
  deep-equality checks stay stable across the smol-toml upgrade.
- Adds a read-only SQL report for `video_minute` compression.

## 5.8.0

Makes PostgreSQL connection sizing configurable and retries transient failures
across the tracking pipeline.

- Sizes the connection pool from `database.pool_size` (`DATABASE_POOL_SIZE`,
  default 20) instead of the Bilibili API concurrency limit, so proxy setups no
  longer open hundreds of connections. The pool is per process and shared by
  every tracked account.
- Retries transient PostgreSQL failures, such as dropped connections and
  failovers, and retries the whole video-processing pipeline for them. Attempts
  come from `application.api_retry_times`.
- Processes each dynamic page in bounded batches, logs the actual video identity
  for failures, and retries failed work items, including related-video
  expansion, before the run ends.
- Checks processed videos once per page with a single batched query and falls
  back to per-video checks if that query fails.
- Runs the unit test suite in CI.

## 5.7.1

Recovers forwarded videos when the feed omits the original video ID by querying
the Polymer detail endpoint with only `id`. Uses the configured dynamic proxy
when present and preserves forward metadata. Cached and embedded video IDs
continue to avoid extra requests.

## 5.7.0

Restores dynamic collection through Bilibili's Polymer feed and adds endpoint
error-rate notifications.

- Fetches one mixed dynamic stream with opaque pagination cursors and resolves
  forwarded videos from embedded originals.
- Uses a single completed-feed frontier per account. Existing progress starts
  one scan within the configured history window; interrupted pagination does
  not advance the frontier.
- Warns once per endpoint per process run when more than half of its latest
  20 completed requests fail, excluding intermediate retries.
- Continues sampling after alerts and exposes recent sample counts, error
  ratios, and triggered status through Prometheus.

## 5.6.0

Recommendation-derived video admission and metadata refresh continue while
unused relationship persistence and processing are removed.

## 5.5.0

Improves minute sampling and To View reconciliation, and adds bounded
recommendation metadata refresh for existing data and new playback-gate
crossings.

- Makes minute sampling retries, failure accounting, scheduling, and
  gate-crossing attribution durable so completed observations continue to
  advance collection.
- Adds authenticated To View sampling with per-account enablement,
  reconciliation, rate-limit handling, and favorite fallback coverage.
- Adds a manual `update-info` command for bounded recommendation metadata
  refreshes, with source predicates and PID V2 admission allowlists.
- Refreshes recommendation metadata after newly persisted minute playback-gate
  crossings while bounding queued and concurrent work.
- Stores observed PID V2 names and preserves sparse recommendation metadata,
  related-video covers, TAG identities, and history cover metadata.
- Processes persisted videos in batches and removes obsolete `video_tags`
  relation writes.
- Makes daily history synchronization bounded and recoverable, with
  deduplication and explicit range backfill support.
- Preserves legacy cookie-account configuration, isolates proxy detail-login
  fallback, and corrects detail diagnostic query parameters.
- Normalizes PostgreSQL text and JSON values by replacing NUL characters and
  lone surrogates with U+FFFD; normalized-key collisions remain validation
  errors.
- Expands configuration guidance for database schema initialization, minute
  collection, To View accounts, recommendations, exports, notifications, and
  application settings.

## 5.4.1

Improves failure isolation for multi-account deployments. Auth failures from
one Bilibili account now disable only that account's authenticated work, while
cookie-independent minute collection and healthy accounts continue running.

- Stops treating expired cookies, risk-control failures, and HTTP 416 responses
  as process-wide fatal exits.
- Sends a warning notification when an account cookie expires or hits
  risk-control, so Telegram warning channels can surface the bad account.
- Skips invalid cookie-file accounts at startup instead of aborting the whole
  process.
- Keeps minute sampling on cookie-free medialist clients, so minute collection
  can continue even when every configured account cookie is invalid.
- Runs account trackers independently and clears retrospective/following-sync
  timers when an account is disabled.
- Gives each account its own dynamic, detail, player, and relation clients to
  avoid cross-account cookie leakage.
- Lets subtitle collection rotate across configured accounts and disable only
  accounts that fail authentication.
- Preserves proxy fallback behavior: HTTP 416 is now handled as a request
  failure, not a global shutdown signal.

## 5.4.0

Repair mode is faster and easier to monitor. Proxy-backed repairs can request multiple detail batches in parallel, report live progress, and avoid unrelated recommendation or owner side effects while rewriting stored video records.

- Added `repair.batch_concurrency` and `REPAIR_BATCH_CONCURRENCY` to control parallel proxy detail batch requests.
- Exposed live repair progress from the repair status API, including totals, success, skip, error, batch progress, rate, elapsed time, and ETA.
- Split proxy repairs into 50-item chunks and runs chunks concurrently while keeping per-video database processing bounded by the application concurrency limit.
- Falls back only the failed proxy chunk to single-video repair, so one failed batch no longer abandons the rest of the repair run.
- Disables recommendation traversal, related-video processing, and owner storage during repair processing to reduce write amplification.
- Documented the new batch concurrency setting in the README and example config.

## 5.3.2

- Handles proxy HTML 404 responses in repair batch detail fetches as deleted item responses.
- Falls back per failed repair chunk instead of abandoning the full batch repair path.
- Adds an index for expiring bootstrap collection rows.
- Reduces idle subtitle polling by sleeping longer when no subtitle job is pending.

## 5.3.1

- Corrects manual and AI subtitle classification by using subtitle track type fields instead of the old AI-type signal.
- Replaces the pending subtitle index with ordering that handles missing view counts.
- Removes the runtime subtitle state row gauge query to keep metrics collection lighter.

## 5.3.0

Adds subtitle collection, storage, state tracking, and metrics for eligible videos.

- Adds `[subtitle]` configuration and a `video_subtitles` storage table.
- Adds subtitle state columns to `video_collection_state` and a migration for marking already eligible videos pending.
- Starts a single subtitle service from the first configured account and stores subtitle body, plain text, style metadata, and terminal state.
- Classifies subtitle outcomes as manual, partial manual, AI-only, no subtitle, skipped, or retrying.
- Lets gate crossings and view thresholds move videos into pending subtitle collection.

## 5.2.1

- Adds repair-only proxy batch fetching for video detail data through the configured API proxy.
- Shares detail extraction between batch repair and single-video repair so owners, related videos, deleted states, unavailable states, and filtering stay consistent.
- Keeps batch detail fetching out of the normal tracker path.

## 5.2.0

Adds a protected repair control API and separates HTTP listener concerns from feature-specific configuration.

- Splits listener and auth settings into `[server]`, Prometheus behavior into `[metrics]`, and repair controls into `[repair]`.
- Adds protected `POST /repair` and `GET /repair/status` endpoints with single-job tracking.
- Validates repair requests with structured JSON, `max_bvids`, and typed filters over known `processed_videos` columns.
- Builds repair filters as parameterized SQL instead of accepting ad hoc raw conditions.
- Refines minute priority behavior with bidirectional adaptive priority and tighter near-gate criteria.

## 5.1.0

Adds optional Prometheus observability for the main runtime, API, database, minute loop, exporters, and notifications.

- Adds `[metrics]` configuration and an optional `/metrics` HTTP server.
- Registers build info, process metrics, API latency/error metrics, tracker cycle metrics, database query/pool metrics, minute batch metrics, notification metrics, export metrics, and fatal-exit counters.
- Updates notification senders to surface failures so metrics can classify channel success and error results.

## 5.0.7

- Adds a 75-second floor for priority-1 polling to match Bilibili counter refresh behavior.
- Reworks near-gate detection and normal scheduling so delayed batches do not cascade.
- Skips ahead after outages instead of creating catch-up storms.

## 5.0.6

- Adds minute batch accumulation for non-gate videos.
- Flushes accumulated minute samples on full batch, timeout, or near-gate video arrival.
- Carries `near_gate` and `due_at` through due selection so next-sleep logic only considers future due times.

## 5.0.5

- Simplifies `video_minute` bulk inserts by deduping incoming `(aid, time)` samples inside the batch.
- Removes the previous cross-table existence lookup from the insert path.
- Ignores local `.pnpm-store/` artifacts.

## 5.0.4

- Fixes PostgreSQL `search_path` initialization by passing startup options to the pool.
- Avoids the previous asynchronous connect-hook race during pool startup.

## 5.0.3

- Reworks adaptive minute collection from queue claim and acknowledgement tasks into a queue-free, state-driven sleep loop.
- Adds migration guidance for abandoning or purging old queue work and backfilling `next_gate_value`.
- Removes queue and tick configuration knobs that are no longer needed when scheduling comes from `video_collection_state`.

## 5.0.2

- Skips forwarded dynamics cleanly when the original dynamic returns HTTP 404.
- Keeps one unavailable forward from failing the whole forward resolution path.

## 5.0.1

- Optimizes minute and gate schema functions, indexes, cleanup paths, SQL helpers, and schema initialization ordering.
- Tightens daily candidate selection around today, yesterday, and seven-day snapshots.
- Expands history tracking so filtered state is captured alongside video history.

## 5.0.0

Introduces adaptive minute-level collection and makes schema changes an explicit install or upgrade step.

- Adds disabled-by-default `[minute]` configuration, `--init-schema`, gate-crossing tracking, minute sample inserts, and the minute runtime loop.
- Adds `video_collection_state` and the original queue-backed minute collection schema.
- Stops running database DDL during normal tracker startup; schema initialization is now opt-in.
- Adds shared API rate limiting.
- Redacts sensitive config and runtime values in logs.

## 4.0.0

Rebuilds the application around PostgreSQL-backed storage and streaming service layers.

- Adds PostgreSQL schema modules for videos, dynamics, users, recommendations, time-series stats, and in-database BV/AV conversion functions.
- Splits runtime work into streaming dynamics fetches and detail-processing services, with cache checks before expensive API calls.
- Adds Netscape cookie-file support with cookie-jar persistence.
- Adds retrospective scans, per-type dynamic watermarks, following-status sync, repair mode, and CSV import tooling.
- Adds recommendation discovery, concurrency control, proxy settings, and richer README/config guidance.

## 3.0.0

Moves the project from environment-variable driven configuration to TOML and schema-validated runtime sections.

- Adds `config.toml` support with Bilibili, application, processing, export, and notification sections.
- Adds HTTP webhook notifications with templated URL, headers, params, and request body support.
- Adds MySQL-backed deduplication helpers for dynamics and processed video data.
- Splits video filtering and card processing into dedicated utilities.
- Switches linting and formatting to Biome.

## 2.12.2

- Adds video detail API wrappers for view, full detail, archive description, and page-list endpoints.
- Adds typed response models for detailed video metadata, rights, stats, pages, dimensions, descriptions, and page lists.

## 2.12.1

- Changes CSV export to merge new rows into the existing file by BVID instead of overwriting it.
- Fixes DuckDB timestamp conversion to use microsecond-scale timestamps.

## 2.12.0

Adds the authenticated API signing and failure handling needed for newer Bilibili endpoints.

- Adds BiliTicket generation, persistence, and renewal during client/tracker startup.
- Adds WBI key fetching, cached WBI state, and request signing helpers.
- Adds fatal handling for cookie expiry, risk-control failures, and IP bans.
- Renames content filtering config to blacklist and whitelist arrays.
- Lets whitelist terms bypass type filtering.

## 2.11.0

- Replaces the follow-only script with a relation manager for follow, unfollow, block, unblock, and remove-follower operations.
- Adds interactive and key-value CLI argument handling for relation management.
- Expands relation API handling with browser-visit simulation, API error mapping, idempotent success handling, and batch fallbacks.

## 2.10.0

- Adds keyword blacklist filtering across title, description, and fetched tags.
- Adds `CONTENT_BLACKLIST` configuration and example environment entry.

## 2.9.0

- Adds relation APIs for following, blocking, and fetching current follows behind relation feature configuration.
- Adds a batch follow script for tab-delimited user CSVs, existing-follow checks, and delayed batches.
- Adds deeper error stack logging and ignores generated `data/` output.

## 2.8.5

- Ignores generated `data/` output in git.
- Logs error stacks in API and state paths to improve debugging.

## 2.8.4

- Zips downloaded platform artifacts before publishing release assets.
- Limits published release assets to generated zip files.

## 2.8.3

- Moves release-action update and generated release notes options into action inputs.
- Leaves runtime code unchanged.

## 2.8.2

- Reworks CI packaging into a platform matrix for Windows, Linux x64, Linux arm64, and macOS arm64.
- Generates platform-specific start scripts inside release artifacts instead of tracking static scripts.

## 2.8.1

- Updates release artifacts to include DuckDB native runtime files.
- Documents storage path settings and normalizes example environment values.

## 2.8.0

- Adds DuckDB export and writes successful batches to DuckDB and CSV while keeping MySQL optional.
- Adds configurable CSV and DuckDB output paths.
- Raises the TypeScript target to ES2020 for BigInt support.

## 2.7.5

- Converts large Bilibili identifiers in dynamic and video types to `bigint`.
- Splits exporters and notifiers into dedicated CSV, MySQL, Telegram, and email modules.

## 2.7.4

- Adds configurable log levels through `LOGLEVEL`.
- Routes API, tracker, and startup logs through the shared logger instead of direct console calls.

## 2.7.3

- Replaces `ts-node` development/start scripts with `tsx`.
- Moves dynamic filtering, forward resolution, deduplication, and card processing out of the tracker into a dedicated helper.

## 2.7.2

- Refactors dynamic processing out of the tracker so forward handling, filtering, and export decisions share one helper path.

## 2.7.1

- Fixes the random User-Agent runtime import path for the ESM package.

## 2.7.0

- Adds email notification support with SMTP host, port, sender, and recipient settings.
- Adds persisted random User-Agent state and sends it on Bilibili API requests.
- Updates README and example environment settings for release-based installation and email configuration.

## 2.6.3

- Adds random User-Agent rotation to reduce repeated identical Bilibili requests.

## 2.6.2

- Fixes dynamic pagination by starting each type from the latest endpoint before walking history.
- Allows release action updates in the workflow and bumps the package version.

## 2.6.1

- Grants the build workflow release-write permission so tagged builds can publish artifacts.
- Leaves runtime code unchanged.

## 2.6.0

- Adds support for video and forwarded dynamic fetch types, including original video resolution for forwards.
- Adds a release packaging workflow that builds platform artifacts and release zips.
- Keeps type filtering, MySQL export, Telegram notification, tag fetch, and max-item support in the release tree.

## 2.5.0

- Adds `MAX_ITEM` to cap the number of fetched dynamics per run.
- Wires the limit into dynamic fetching and tracker processing.

## 2.4.1

- Removes the Docker build path from the release flow.

## 2.4.0

- Adds Telegram notification support for API and runtime messages.
- Adds Telegram bot token and chat ID configuration.

## 2.3.1

- Fixes Bilibili card handling in the bundled build path.

## 2.3.0

- Switches production bundling to `@vercel/ncc`.
- Updates package and build scripts for bundled executable packaging.

## 2.2.1

- Changes MySQL inserts to ignore duplicate videos instead of failing.
- Keeps batched insertion into the configured MySQL table.

## 2.2.0

- Adds optional MySQL export alongside CSV output.
- Adds MySQL connection and table settings to configuration docs.

## 2.1.0

- Adds type ID filtering so only selected Bilibili video categories are exported.
- Documents `TYPE_ID_WHITE_LIST` configuration.

## 2.0.0

Reworks the app into a TypeScript tracker with separate API, config/state, service, and utility layers.

- Adds persisted dynamic state so polling can resume from the last processed dynamic.
- Keeps CSV export as the baseline output path.
