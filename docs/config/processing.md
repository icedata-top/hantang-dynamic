# Processing Configuration

`[processing]` controls feature flags, the content blacklist and the zones that
require a virtual-singer trace. Video and recommendation allowlists are
configured under `[whitelist]`.

## Feature flags

```toml
[processing.features]
enable_tag_fetch = false
enable_user_relation = false
enable_deduplication = true
enable_recommendation = false
max_recommendation_depth = 1
```

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `enable_tag_fetch` | `ENABLE_TAG_FETCH` | `false` | Fetch video tags. |
| `enable_user_relation` | `ENABLE_USER_RELATION` | `false` | Enable user relation features. |
| `enable_deduplication` | `ENABLE_DEDUPLICATION` | `true` | Deduplicate by AID. |
| `enable_recommendation` | `ENABLE_RECOMMENDATION` | `false` | Enable related-video expansion when `enable_related_expansion` is unset. |
| `max_recommendation_depth` | `MAX_RECOMMENDATION_DEPTH` | `1` | Related-video expansion depth when `max_related_expansion_depth` is unset. |

## Filtering

```toml
[processing.filtering]
content_blacklist = []
content_blacklist_unless_singer_named = []
trace_required_tid_v2 = []
trace_required_type_ids = []
```

| TOML key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `content_blacklist` | `CONTENT_BLACK_LIST` | `[]` | Keywords to exclude. |
| `content_blacklist_unless_singer_named` | `CONTENT_BLACK_LIST_UNLESS_SINGER_NAMED` | `[]` | Keywords to exclude, with an exception for the description. |
| `trace_required_tid_v2` | `TRACE_REQUIRED_TID_V2_LIST` | `[]` | `tid_v2` values where a video needs a virtual-singer trace. |
| `trace_required_type_ids` | `TRACE_REQUIRED_TYPE_ID_LIST` | `[]` | The same by video type, for videos whose `tid_v2` is missing or 0. |

A keyword in `content_blacklist_unless_singer_named` rejects a video when it is
in the title or tags. In the description it rejects only when the title, tags and
description name no voicebank, singing engine or vocal-synth community; campaign
names and the matched-song tag do not count. This suits a phrase such as
`人声本家`, which the description of a virtual singer's cover uses to point to a
human original. A keyword that is also in `content_blacklist` rejects everywhere.

The two `trace_required_*` lists are for general zones, such as original music or
hand-drawn animation, which hold videos about virtual singers beside many others.
In a listed zone, a video that passed every other check is rejected when nothing
points to a virtual singer. The zone is the video's `tid_v2`;
`trace_required_type_ids` is read only when `tid_v2` is missing or 0. Empty lists
turn the rule off, and content keywords do not bypass it.

Any of these counts as a trace:

- evidence that keeps a video in the MySQL export, or an instrumental
  performance or AI voice conversion cover, which the export leaves out;
- 人力, meme voices such as 哈基米, and a few further voicebank names and
  spellings in the title, tags or description;
- a source video named in the description, for example after 本家 or 原曲;
- a song that bilibili matched to the audio (the `发现《…》` tag) whose name has
  a voicebank or producer, or whose title is in `src/utils/songTitles.json`.

The matched-song tag is read from the fetched video and not stored.
`scripts/build-song-titles.mjs` builds the title list from per-title counts.

For environment variables, list values are comma-separated. Both blacklists are
applied after the video allowlists; matching an allowlist never bypasses them.

## Video allowlists and the recommendation whitelist

Video allowlists use these TOML keys. A TOML value takes precedence over the
corresponding environment variable; environment list values are
comma-separated. Empty TOML arrays explicitly disable a list.

```toml
[whitelist.video]
type_ids = []
tid_v2 = []
copyright_types = []
content_keywords = []
```

| TOML key | Environment variable | Default | Effect |
| --- | --- | --- | --- |
| `whitelist.video.type_ids` | `TYPE_ID_WHITE_LIST` | `[]` | Video types admitted by the type check. The same values also seed the monitoring `tid_v1` fallback list once, when the collection whitelist table is first created; later runs do not re-seed it. |
| `whitelist.video.tid_v2` | `TID_V2_WHITE_LIST` | `[]` | `tid_v2` values the type check also admits, besides `type_ids`. |
| `whitelist.video.copyright_types` | `COPYRIGHT_WHITE_LIST` | `[]` | Copyright types admitted by the copyright check. |
| `whitelist.video.content_keywords` | `CONTENT_WHITE_LIST` | `[]` | Keywords that bypass the type and copyright checks. Blank keywords are invalid. |

An empty video type or copyright list disables that check. A matching content
keyword bypasses those checks, while `processing.filtering.content_blacklist`
still excludes matching videos.

The type check passes a video when its type is in `type_ids` or its `tid_v2` is
in `whitelist.video.tid_v2`. The `tid_v2` list only adds videos: it never
rejects a listed type, and it has no effect while `type_ids` is empty. Copyright
and blacklist checks still apply to the videos it adds. The filter runs when a
video is stored or fully refetched; changing the list does not re-evaluate
videos already stored.

The `pid_v2` whitelist that admits related videos is **not** a TOML setting. It
lives in the database table `collection_whitelist` (kind `pid_v2`), together
with the `tid_v2` list that decides which videos are minute-monitored. See
[Monitoring whitelist](database.md#monitoring-whitelist). Recommendation
admission requires a listed `pid_v2`, and the list is read at the start of each
collection run, so edits apply without a restart. `--update-info
--pid-v2-whitelist` overrides the database list for that run only.

`whitelist.recommendation.pid_v2` and `UPDATE_INFO_PID_V2_WHITELIST` are
deprecated: they now only seed `collection_whitelist` the first time
`pnpm init-schema` creates it. Changing them afterwards has no effect.

On startup, the app automatically moves these former TOML keys in `config.toml`
to their current locations:

| Former TOML key | Current TOML key |
| --- | --- |
| `processing.filtering.type_id_whitelist` | `whitelist.video.type_ids` |
| `processing.filtering.copyright_whitelist` | `whitelist.video.copyright_types` |
| `processing.filtering.content_whitelist` | `whitelist.video.content_keywords` |
| `processing.filtering.pid_v2_whitelist` | `whitelist.recommendation.pid_v2` |

The migration preserves other configuration text and comments. It stops without
changing the file if a destination key already exists or the old key uses quoted
or dotted TOML syntax. Move those keys manually before restarting. Keep
`processing.filtering.content_blacklist` where it is. Existing environment
variable names remain valid.
