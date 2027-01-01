import type { Pool } from "pg";
import { config } from "../../config/index.js";
import { logger } from "../../utils/logger.js";

/** The only list left: which related-video cards get their details fetched. */
export type CollectionWhitelistKind = "pid_v2";

/**
 * Create the database-resident list of pid_v2 values whose related videos are
 * admitted. It has no say in minute sampling. The table is the single source of
 * truth: edit it with plain SQL. `whitelist.recommendation.pid_v2` is read only
 * once, to seed the table the first time it is created.
 */
export async function initCollectionWhitelistSchema(pool: Pool): Promise<void> {
  const existing = await pool.query<{ present: boolean }>(
    "SELECT to_regclass('collection_whitelist') IS NOT NULL AS present",
  );
  const alreadyCreated = existing.rows[0]?.present === true;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS collection_whitelist (
      kind text NOT NULL,
      value integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (kind, value),
      CONSTRAINT chk_collection_whitelist_kind CHECK (kind = 'pid_v2')
    )
  `);

  // Older tables also hold the zone lists that used to decide sampling.
  await pool.query("DELETE FROM collection_whitelist WHERE kind <> 'pid_v2'");
  await pool.query(`
    ALTER TABLE collection_whitelist
    DROP CONSTRAINT IF EXISTS chk_collection_whitelist_kind
  `);
  await pool.query(`
    ALTER TABLE collection_whitelist
    ADD CONSTRAINT chk_collection_whitelist_kind CHECK (kind = 'pid_v2')
  `);
  await pool.query(`
    DROP FUNCTION IF EXISTS fn_collection_whitelist_match(integer, integer)
  `);
  await pool.query(`
    DROP FUNCTION IF EXISTS fn_collection_whitelist_match_v1(integer)
  `);

  if (!alreadyCreated) {
    const seeds = config.whitelist.recommendation.pidV2;
    for (const value of seeds) {
      await pool.query(
        `INSERT INTO collection_whitelist (kind, value)
         VALUES ('pid_v2', $1)
         ON CONFLICT (kind, value) DO NOTHING`,
        [value],
      );
    }
    logger.info(
      `collection_whitelist: created and seeded with ${seeds.length} value(s) from config`,
    );
  }
}
