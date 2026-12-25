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

## Catch-up of missed videos

Videos are exported right after they are stored. While MySQL export is enabled,
the running service also looks for stored videos that missed it, at startup and
then one hour after each pass ends. This covers videos added by the
recommendation refresh or the retrospective scan, a fetch interrupted by a
restart or an error, and a failed MySQL write.

- A video is written when it passed the filter, is not marked deleted and its
  `aid` is absent from the PostgreSQL table `video_static`. Existing MySQL rows
  are never changed.
- Only videos first stored between 30 days and 2 hours ago are considered, and
  one pass writes at most 2,000, oldest first. The rest follow in later passes.
- `--repair` can make an old video pass the filter. It is picked up only if it
  was first stored within those 30 days.

The catch-up relies on the hourly `sync_video_static_from_mysql` job, which
copies the MySQL table into `video_static`. Without that job, already exported
videos keep being offered again; MySQL ignores them, but they can hold back
missed ones.

