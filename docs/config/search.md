# Keyword Search Configuration

`[search]` finds newly published videos by searching Bilibili for keywords,
newest first. It is disabled by default.

```toml
[search]
enabled = true
interval_ms = 600000
keywords = ["洛天依", "言和", "乐正绫", "乐正龙牙", "徵羽摩柯", "墨清弦", "星尘", "海伊", "赤羽", "诗岸", "苍穹", "永夜", "心华", "中文VOCALOID"]
```

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `enabled` | `SEARCH_ENABLED` | `false` | Run the search. |
| `interval_ms` | `SEARCH_INTERVAL_MS` | `600000` | Wait after a round before the next one. |
| `keywords` | `SEARCH_KEYWORDS` | the list above | Keywords to search, comma-separated in the environment. |

## What a round does

Each keyword is paged, 50 videos at a time, until a page holds nothing unseen.
Only videos published in the last 24 hours are taken. The first round after a
start walks all 24 hours, as does the next round for a keyword whose walk
failed. Bilibili serves at most 1000 results, which for a busy keyword is about
two days.

A video that passes the [content rules](./processing.md) is stored like one
found in a feed. Like those, it is exported and sampled only if the export
classifier does not reject it, so a logged video can still wait for another
writer to add it to `video_static`. A video the content rules reject is not stored: a stored
rejection would keep it out of sampling even when another writer later adds it
to `video_static`. The search remembers rejections until the video is 24 hours
old or the service restarts.

Each stored video is logged with the minutes since its publication, and counted
in `bili_tracker_videos_processed_total{uid="search"}`.

## Requests

Searches are anonymous and go through `bilibili.api_proxy_url` when it is set.
About a third of the answers are degraded: code 0, but 20 videos ranked by
relevance. The search recognises them by the page size and asks again, up to 8
times for one page.

HTTP 412 and codes `-412` and `-352` are refusals. Without a proxy the first one
ends the round. With a proxy the request is sent again, and a page refused
through all attempts ends the round.
