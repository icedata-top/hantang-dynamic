import type { Pool } from "pg";

/**
 * Read-only queries for the follow planner. They need SELECT on
 * video_content_labels besides the tables the tracker uses.
 */

/**
 * A wider match than the Chinese-singer names of `chineseVsingerVideo`, so that
 * the text of only these videos has to leave the database.
 */
export const CHINESE_HINT =
  "天依|tian ?yi|言和|乐正|樂正|阿绫|yuezheng|墨清弦|徵羽|徴羽|诗岸|陈水若|龙澄清岚|幻晓伊|夏语遥|青溯|东方栀子|星尘|永夜|虚拟歌手|中v|vsinger";

export interface StoredVideoRow {
  aid: string;
  user_id: string;
  pubdate: string | null;
  deleted: boolean;
  collected: boolean;
  /** Null unless the video might be a Chinese virtual singer one. */
  title: string | null;
  tag: string | null;
  description: string | null;
  is_song: string | null;
  is_virtual_singer: string | null;
  is_chinese_virtual_singer_song: boolean | null;
}

/** Uploaders with at least two listed videos that might be Chinese ones. */
export async function findCandidateUploaders(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ user_id: string }>(
    `SELECT s.user_id::text AS user_id
     FROM video_static s
     LEFT JOIN video_content_labels l
       ON l.aid = s.aid AND l.is_chinese_virtual_singer_song
     WHERE s.user_id > 0
       AND (l.aid IS NOT NULL
            OR s.title || ' ' || COALESCE(s.tag, '') ~* $1)
     GROUP BY s.user_id
     HAVING count(*) >= 2`,
    [CHINESE_HINT],
  );
  return result.rows.map((row) => row.user_id);
}

export async function findUploaderProfiles(
  pool: Pool,
  mids: string[],
): Promise<Map<string, { name: string; fans: number }>> {
  const result = await pool.query<{
    user_id: string;
    user_name: string | null;
    fans: number | null;
  }>(
    `SELECT user_id::text AS user_id, user_name, fans
     FROM discovered_users WHERE user_id = ANY($1::bigint[])`,
    [mids],
  );
  return new Map(
    result.rows.map((row) => [
      row.user_id,
      { name: row.user_name ?? "", fans: row.fans ?? 0 },
    ]),
  );
}

/** Every stored upload of these uploaders, from both video tables. */
export async function findUploads(
  pool: Pool,
  mids: string[],
): Promise<StoredVideoRow[]> {
  const result = await pool.query<StoredVideoRow>(
    `WITH uploads AS (
       SELECT COALESCE(s.aid, p.aid) AS aid,
              COALESCE(s.user_id, p.user_id) AS user_id,
              COALESCE(extract(epoch FROM s.pubdate)::bigint, p.pubdate) AS pubdate,
              COALESCE(p.is_deleted, FALSE) AS deleted,
              s.aid IS NOT NULL AND s.priority IS DISTINCT FROM -1 AS collected,
              COALESCE(s.title, p.title) AS title,
              COALESCE(s.tag, p.tag) AS tag,
              COALESCE(s.description, p.description) AS description
       FROM (SELECT * FROM video_static WHERE user_id = ANY($1::bigint[])) s
       FULL JOIN (SELECT * FROM processed_videos WHERE user_id = ANY($1::bigint[])) p
         ON p.aid = s.aid
     )
     SELECT u.aid::text AS aid, u.user_id::text AS user_id, u.pubdate::text AS pubdate,
            u.deleted, u.collected,
            CASE WHEN h.hint THEN u.title END AS title,
            CASE WHEN h.hint THEN u.tag END AS tag,
            CASE WHEN h.hint THEN u.description END AS description,
            l.is_song, l.is_virtual_singer, l.is_chinese_virtual_singer_song
     FROM uploads u
     LEFT JOIN video_content_labels l ON l.aid = u.aid
     CROSS JOIN LATERAL (
       SELECT COALESCE(l.is_chinese_virtual_singer_song, FALSE)
              OR COALESCE(u.title, '') || ' ' || COALESCE(u.tag, '') ~* $2 AS hint
     ) h`,
    [mids, CHINESE_HINT],
  );
  return result.rows;
}

/** Which of these videos the database holds, and which of those are listed. */
export async function findStoredAids(
  pool: Pool,
  aids: string[],
): Promise<Set<string>> {
  const result = await pool.query<{ aid: string }>(
    `SELECT aid::text AS aid FROM video_static WHERE aid = ANY($1::bigint[])
     UNION
     SELECT aid::text FROM processed_videos WHERE aid = ANY($1::bigint[])`,
    [aids],
  );
  return new Set(result.rows.map((row) => row.aid));
}
