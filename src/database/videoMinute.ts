import type { Pool, PoolClient } from "pg";
import type {
  PersistableVideoMinuteSample,
  VideoMinuteSample,
} from "../types/models/minute.js";

const INSERT_VIDEO_MINUTE_SQL = `
  INSERT INTO video_minute (
    "time",
    aid,
    coin,
    favorite,
    danmaku,
    "view",
    reply,
    share,
    "like"
  )
  SELECT DISTINCT ON (aid, "time")
    "time",
    aid,
    coin,
    favorite,
    danmaku,
    "view",
    reply,
    share,
    "like"
  FROM unnest(
    $1::timestamptz[],
    $2::bigint[],
    $3::integer[],
    $4::integer[],
    $5::integer[],
    $6::integer[],
    $7::integer[],
    $8::integer[],
    $9::integer[]
  ) AS t(
    "time",
    aid,
    coin,
    favorite,
    danmaku,
    "view",
    reply,
    share,
    "like"
  )
  ORDER BY aid, "time"
`;

function sampleParams(samples: VideoMinuteSample[]): unknown[] {
  return [
    samples.map((sample) => sample.time),
    samples.map((sample) => sample.aid.toString()),
    samples.map((sample) => sample.coin ?? null),
    samples.map((sample) => sample.favorite ?? null),
    samples.map((sample) => sample.danmaku ?? null),
    samples.map((sample) => sample.view ?? null),
    samples.map((sample) => sample.reply ?? null),
    samples.map((sample) => sample.share ?? null),
    samples.map((sample) => sample.like ?? null),
  ];
}

export interface VideoMinuteGateCrossing {
  aid: bigint;
  gateValue: bigint;
}

export interface VideoMinuteInsertResult {
  inserted: number;
  gateCrossings: VideoMinuteGateCrossing[];
  gateCrossingsError?: unknown;
}

/**
 * Videos whose next gate these samples reach, whether or not a crossing row is
 * recorded for it. To be read before the samples are written, which moves the
 * gate on.
 */
async function getReachedGates(
  client: Pick<PoolClient, "query">,
  samples: VideoMinuteSample[],
): Promise<VideoMinuteGateCrossing[]> {
  const result = await client.query<{ aid: string; gate_value: string }>(
    `SELECT DISTINCT state.aid, state.next_gate_value AS gate_value
     FROM unnest($1::bigint[], $2::timestamptz[], $3::bigint[])
       AS sample(aid, "time", "view")
     JOIN video_collection_state AS state ON state.aid = sample.aid
     WHERE sample."view" >= state.next_gate_value
       AND (state.last_minute_success_at IS NULL
         OR sample."time" > state.last_minute_success_at)
       AND NOT EXISTS (
         SELECT 1
         FROM video_collection_gate_crossings AS crossing
         WHERE crossing.aid = state.aid
           AND crossing.gate_value = state.next_gate_value
       )`,
    [
      samples.map((sample) => sample.aid.toString()),
      samples.map((sample) => sample.time),
      samples.map((sample) => sample.view ?? null),
    ],
  );
  return result.rows.map((row) => ({
    aid: BigInt(row.aid),
    gateValue: BigInt(row.gate_value),
  }));
}

/** Persist samples and return the view gates this write reaches. */
export async function insertVideoMinuteSamplesWithGateCrossings(
  pool: Pool,
  samples: VideoMinuteSample[],
): Promise<VideoMinuteInsertResult> {
  if (samples.length === 0) return { inserted: 0, gateCrossings: [] };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT aid
       FROM video_collection_state
       WHERE aid = ANY($1::bigint[])
       ORDER BY aid
       FOR UPDATE`,
      [samples.map((sample) => sample.aid.toString())],
    );
    let gateCrossings: VideoMinuteGateCrossing[] = [];
    let gateCrossingsError: unknown;
    await client.query("SAVEPOINT minute_gate_crossings");
    try {
      gateCrossings = await getReachedGates(client, samples);
      await client.query("RELEASE SAVEPOINT minute_gate_crossings");
    } catch (error) {
      gateCrossingsError = error;
      await client.query("ROLLBACK TO SAVEPOINT minute_gate_crossings");
    }
    const written = await client.query(
      INSERT_VIDEO_MINUTE_SQL,
      sampleParams(samples),
    );
    await client.query("COMMIT");
    return {
      inserted: written.rowCount ?? 0,
      gateCrossings,
      ...(gateCrossingsError === undefined ? {} : { gateCrossingsError }),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function insertVideoMinuteSamples(
  pool: Pool,
  samples: VideoMinuteSample[],
): Promise<number> {
  if (samples.length === 0) return 0;
  const result = await pool.query(
    INSERT_VIDEO_MINUTE_SQL,
    sampleParams(samples),
  );
  return result.rowCount ?? 0;
}

export async function getLatestVideoMinuteSamples(
  pool: Pool,
  aids: bigint[],
): Promise<Map<bigint, PersistableVideoMinuteSample>> {
  if (aids.length === 0) return new Map();
  // One index probe per video: DISTINCT ON would read its whole history.
  const result = await pool.query<{
    aid: string;
    time: Date;
    coin: number | null;
    favorite: number | null;
    danmaku: number | null;
    view: number;
    reply: number | null;
    share: number | null;
    like: number | null;
  }>(
    `SELECT requested.aid, latest.*
     FROM unnest($1::bigint[]) AS requested(aid)
     CROSS JOIN LATERAL (
       SELECT "time", coin, favorite, danmaku, "view", reply, share, "like"
       FROM video_minute
       WHERE aid = requested.aid
         AND "view" IS NOT NULL
       ORDER BY "time" DESC
       LIMIT 1
     ) latest`,
    [aids.map((aid) => aid.toString())],
  );

  return new Map(
    result.rows.map((row) => {
      const aid = BigInt(row.aid);
      return [
        aid,
        {
          aid,
          time: new Date(row.time),
          coin: row.coin,
          favorite: row.favorite,
          danmaku: row.danmaku,
          view: row.view,
          reply: row.reply,
          share: row.share,
          like: row.like,
        },
      ];
    }),
  );
}

/**
 * Those of the videos whose list samples are compared: they have a collection
 * state and are not marked deleted.
 */
export async function getComparableMinuteVideos(
  pool: Pool,
  aids: bigint[],
): Promise<Set<bigint>> {
  if (aids.length === 0) return new Set();
  const result = await pool.query<{ aid: string }>(
    `SELECT aid
     FROM video_collection_state
     WHERE aid = ANY($1::bigint[])
       AND priority <> -1`,
    [aids.map((aid) => aid.toString())],
  );
  return new Set(result.rows.map((row) => BigInt(row.aid)));
}
