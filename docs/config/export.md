# Export Configuration

`[export]` currently contains optional MySQL export settings.

```toml
[export]
[export.mysql]
enabled = false
host = ""
port = 3306
username = ""
password = ""
database = ""
table = ""
```

## MySQL fields

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `MYSQL_ENABLED` | `false` | Enable MySQL export. |
| `host` | `MYSQL_IP` | none | MySQL host. |
| `port` | `MYSQL_PORT` | none | MySQL port. |
| `username` | `MYSQL_USERNAME` | none | MySQL user. |
| `password` | `MYSQL_PASSWORD` | none | MySQL password. |
| `database` | `MYSQL_DATABASE` | none | MySQL database. |
| `table` | `MYSQL_TABLE` | none | MySQL table. |

Leave MySQL export disabled unless all connection fields are configured.

## Which videos are written

Passing the filter is not enough: the title, tags, description and type must also
show that the video is about vocal synthesis. Videos that name a voicebank,
engine or the community are written, and so are uncertain ones, such as a cover
that only names a known producer. Campaign names like `让虚拟歌手为你唱` and the
automatic `发现《...》` music tag do not count. The rule is
`src/utils/vocalSynth.ts`. It applies to every write to MySQL, including
`--import` and the catch-up below. Notifications do not use it.

## Catch-up of missed videos

Videos are exported right after they are stored. While MySQL export is enabled,
the running service also looks for stored videos that missed it, at startup and
then one hour after each pass ends. This covers videos added by the
recommendation refresh or the retrospective scan, a fetch interrupted by a
restart or an error, and a failed MySQL write.

- A video is written when it passed the filter and the rule above, is not marked
  deleted and its `aid` is absent from the PostgreSQL table `video_static`.
  Existing MySQL rows are never changed.
- Only videos first stored between 7 days and 2 hours ago are considered, and
  one pass writes at most 2,000, oldest first, and examines at most 50,000. The
  next pass continues after the last video examined, or repeats the pass if the
  MySQL write failed. Once all are examined, or after a restart, it begins with
  the oldest again.
- `--repair` can make an old video pass the filter. It is picked up only if it
  was first stored within those 7 days.

The catch-up relies on the hourly `sync_video_static_from_mysql` job, which
copies the MySQL table into `video_static`. Without that job, already exported
videos are written again; MySQL ignores them, but they delay the missed ones.

