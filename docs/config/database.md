# Database Configuration

`[database]` configures PostgreSQL.

```toml
[database]
url = "postgresql://localhost:5432/hantang"
schema = "public"
pool_size = 20
```

## Fields

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `url` | `DATABASE_URL` | `postgresql://localhost:5432/hantang` | PostgreSQL connection URL. |
| `schema` | `DATABASE_SCHEMA` | `public` | PostgreSQL schema used as `search_path`. |
| `pool_size` | `DATABASE_POOL_SIZE` | `20` | Maximum pooled PostgreSQL connections. Keep it at or below the server's `max_connections` budget, leaving headroom for other clients. |

## Pruning the MySQL source

The MySQL `video_daily` table is append-only and only this project deletes from
it. The `sync_video_daily_from_mysql` cron job runs every hour from 02:30 to
22:30 UTC and copies the rows that PostgreSQL does not have yet, so rows the
crawler writes late are picked up by the next run. Runs from 02:30 to 11:30 UTC
copy every source date and then run `TRUNCATE` on the `mysql_video_daily`
foreign table. The later runs overlap the crawl: they copy the last three dates
and leave the source as it is. The job commits every 5,000 rows, because minute
sampling waits for the collection state rows of a batch until its commit. A
pruning run truncates only when:

- every source row has a `record_date`;
- every date's target row count is at least the number of source keys staged
  for it; and
- the source row count is unchanged from the snapshot taken before copying.

If rows were appended during the copy, the job repeats the copy up to three
passes and otherwise keeps the source until the next run. Rows appended between
the final count and the `TRUNCATE` itself cannot be detected, so change the
pruning hours if your crawler writes while those runs are active.

Requirements: `mysql_fdw` with `TRUNCATE` support (PostgreSQL 14+, foreign
table not marked `truncatable 'false'`) and a MySQL user that may empty the
table. Re-run `pnpm init-schema` to install the updated job.

The pool belongs to one process and is shared by every tracked account, so the
budget is per process rather than per account. Size it for the busiest account
count you run (`pool_size` should be at least the number of accounts multiplied
by their effective page concurrency) and leave the server's `max_connections`
budget room for other clients.

## Schema initialization

Normal startup does not create or alter database objects. Run schema
initialization explicitly during install or upgrade:

```bash
pnpm init-schema
```

or with an executable:

```bash
./bilibili-dynamic-subscribe-linux --init-schema
```

This command runs DDL. Use it only when you intend to install or upgrade schema
objects.

The schema command leaves historical `processed_videos.mission_id` values
nullable. To populate valid values already present in `extras`, run the optional
maintenance command after schema initialization:

```bash
pnpm backfill-mission-ids
```

or with an executable:

```bash
./bilibili-dynamic-subscribe-linux --backfill-mission-ids
```

The command commits updates in batches of 10,000. It is safe to interrupt and
rerun because each pass selects only rows whose `mission_id` is still null.

## Videos admitted by hand

`processed_videos.always_admit` keeps a video that the content rules reject. A
trigger stores such a row as passed (`is_filtered = true`) whatever a refetch,
`/repair` or a later rule change decides, and re-enables sampling when the video
comes back after a deleted mark. Setting the mark does not by itself re-enable a
video that is already at priority `-1`:

```sql
UPDATE processed_videos SET always_admit = true WHERE aid = 170001;
UPDATE video_collection_state SET priority = 0 WHERE aid = 170001 AND priority = -1;
SELECT fn_refresh_video_collection_state_from_daily(ARRAY[170001]::bigint[]);
```

## Which videos are sampled

Every video in `video_static` is minute-sampled, whatever its zone or label.
`fn_start_video_collection(aids)` gives a listed video its
`video_collection_state` row:

| Video | Result |
| --- | --- |
| Has daily rows | The daily figures set its priority. |
| Published in the last `processed_backfill_new_video_age_days` days, no daily gain yet | Starts the trial: `bootstrap_priority` for `bootstrap_ttl_hours`. A trial is not started twice. |
| Older, no daily figures | Row at priority 0 until daily figures arrive. |
| Filtered out, deleted, or already at priority `-1` | Left as it is. |

It is called in two places:

- The exporter, right after it has written videos to MySQL.
- The trigger `trg_video_static_collection_state`, when the hourly copy inserts
  rows into `video_static`. This also covers videos that something other than
  this application wrote to MySQL. Its function runs with the rights of the
  owner of `video_collection_state`, so a role that may only write
  `video_static` can still insert.

A trigger on `processed_videos` locks a video at priority `-1` when it is
filtered out or deleted, and calls the function for a listed video that is
stored, or passes again. A refetch or `/repair` that finds a locked video public
and passing resets its priority to `0` first.

`fn_upsert_collection_state_from_processed_video` still accepts the formal label
arguments, because a classification trigger installed outside this schema may
call it. They have no effect.

## Related-video list

The table `collection_whitelist` lists the `pid_v2` values (`kind = 'pid_v2'`)
whose related-video cards get their details fetched and stored. It has no say in
sampling. Recommendation refresh reads it at the start of each run, so edits
apply without a restart:

```sql
INSERT INTO collection_whitelist (kind, value) VALUES ('pid_v2', 1234)
ON CONFLICT DO NOTHING;
```

`pnpm init-schema` creates the table and seeds it once from
`whitelist.recommendation.pid_v2`. Later runs never re-seed it.

## View gate crossings

`video_collection_gate_crossings` has one row for each video and view gate
(every 1,000 below 10,000, every 10,000 below 100,000, every 100,000 above) that
the minute history shows being passed. Only the minute trigger on `video_minute`
writes it.

| Column | Meaning |
| --- | --- |
| `previous_at`, `previous_view` | The last minute sample below the gate. |
| `crossed_at`, `current_view` | The first minute sample at or above it. |

The gate was passed after `previous_at` and no later than `crossed_at`; the
distance between the two is how exact the time is. A jump over several gates
gives one row for each, with the same two samples.

There is no row when that time cannot be known: the first sample of a video was
already at or above the gate, or the video passed it without minute samples on
both sides. Subtitle state and recommendation refresh follow the view count, so
they go on without a row.

Rows written before `previous_at` existed are corrected once by
`scripts/fix-gate-crossing-times.sql`.
