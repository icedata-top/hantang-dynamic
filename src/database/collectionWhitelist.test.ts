import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { config } from "../config/index.js";
import { getCollectionWhitelist } from "./collectionWhitelist.js";
import { initCollectionStateSchema } from "./schema/collection_state.js";
import { initCollectionWhitelistSchema } from "./schema/collection_whitelist.js";
import { initializeSchema } from "./schema/index.js";

interface Call {
  sql: string;
  values?: unknown[];
}

function createPool(options: { tableExists: boolean }) {
  const calls: Call[] = [];
  const query = async (sql: string, values?: unknown[]) => {
    calls.push({ sql, values });
    if (sql.includes("to_regclass('collection_whitelist')")) {
      return { rows: [{ present: options.tableExists }], rowCount: 1 };
    }
    if (sql.includes("FROM pg_extension")) {
      return { rows: [{ installed: false }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = { query, release() {} };
  return {
    pool: { query, connect: async () => client } as unknown as Pool,
    calls,
  };
}

async function withSeedConfig<T>(
  pidV2: number[],
  run: () => Promise<T>,
): Promise<T> {
  const original = config.whitelist.recommendation.pidV2;
  config.whitelist.recommendation.pidV2 = pidV2;
  try {
    return await run();
  } finally {
    config.whitelist.recommendation.pidV2 = original;
  }
}

function inserts(calls: Call[]): unknown[][] {
  return calls
    .filter((call) => call.sql.includes("INSERT INTO collection_whitelist"))
    .map((call) => call.values ?? []);
}

test("a newly created whitelist is seeded once from the config values", async () => {
  const { pool, calls } = createPool({ tableExists: false });

  await withSeedConfig([7, 11], () => initCollectionWhitelistSchema(pool));

  assert.deepEqual(inserts(calls), [[7], [11]]);
});

test("an existing whitelist is never re-seeded and loses its zone lists before the check narrows", async () => {
  const { pool, calls } = createPool({ tableExists: true });

  await withSeedConfig([7], () => initCollectionWhitelistSchema(pool));

  assert.deepEqual(inserts(calls), []);
  const sql = calls.map((call) => call.sql);
  const removed = sql.findIndex((s) =>
    s.includes("DELETE FROM collection_whitelist WHERE kind <> 'pid_v2'"),
  );
  const narrowed = sql.findIndex((s) =>
    s.includes("ADD CONSTRAINT chk_collection_whitelist_kind"),
  );
  assert.ok(removed >= 0 && removed < narrowed);
});

test("whitelist lookup reads one kind in a stable order", async () => {
  const calls: Call[] = [];
  const pool = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      return { rows: [{ value: 7 }, { value: "11" }], rowCount: 2 };
    },
  } as unknown as Pool;

  const values = await getCollectionWhitelist(pool, "pid_v2");

  assert.deepEqual(values, [7, 11]);
  assert.match(calls[0]?.sql ?? "", /WHERE kind = \$1 ORDER BY value/);
  assert.deepEqual(calls[0]?.values, ["pid_v2"]);
});

test("no zone or label list takes part in the collection state functions", async () => {
  const { pool, calls } = createPool({ tableExists: true });

  await initCollectionStateSchema(pool);

  const created = calls
    .map((call) => call.sql)
    .filter((sql) => /CREATE (OR REPLACE )?(FUNCTION|TRIGGER)/.test(sql))
    .join("\n");
  assert.doesNotMatch(created, /collection_whitelist|type_id|pid_v2/);
  assert.match(
    created,
    /AFTER INSERT ON video_static\s+REFERENCING NEW TABLE AS inserted/,
  );
  // Roles that may write video_static only must still be able to insert.
  assert.match(
    created,
    /FUNCTION fn_video_static_collection_state\(\)[^$]*\$\$[^$]*\$\$ LANGUAGE plpgsql SECURITY DEFINER/,
  );
  // A definer function left executable can be attached to anyone's temp table.
  const definer = calls.find((call) => call.sql.includes("SECURITY DEFINER"));
  assert.match(
    definer?.sql ?? "",
    /REVOKE EXECUTE ON FUNCTION fn_video_static_collection_state\(\) FROM PUBLIC/,
  );
});

test("schema initialization creates video_static and the trial function before the trigger", async () => {
  const { pool, calls } = createPool({ tableExists: true });

  await initializeSchema(pool, "public");

  const at = (text: string) =>
    calls.findIndex((call) => call.sql.includes(text));
  const table = at("CREATE TABLE IF NOT EXISTS video_static");
  const start = at("CREATE OR REPLACE FUNCTION fn_start_video_collection(");
  const trigger = at("CREATE TRIGGER trg_video_static_collection_state");
  assert.ok(table >= 0 && start >= 0);
  assert.ok(trigger > table && trigger > start);
});
