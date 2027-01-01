import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { getDesiredWatchLaterSet, syncWatchLaterSnapshot } from "./watchLater";

test("desired sets use deterministic 600/400 pools for one through three accounts", async () => {
  for (const accounts of [1, 2, 3]) {
    let query = "";
    let values: unknown[] | undefined;
    await getDesiredWatchLaterSet(
      {
        async query(sql: string, parameters?: unknown[]) {
          query = sql;
          values = parameters;
          return { rows: [] };
        },
      } as Pool,
      accounts * 1_000,
      [5n, 6n],
      60,
    );
    assert.match(query, /LIMIT \(\$1 \* 3 \/ 5\)/);
    assert.match(query, /\(\$1 \* 2 \/ 5\)/);
    // 60 minutes or less goes first; listed videos are favoured on both sides.
    assert.match(
      query,
      /WHEN aid = ANY\(\$2::bigint\[\]\) THEN 1\s+WHEN priority <= 60 THEN 2\s+ELSE 8/,
    );
    assert.match(
      query,
      /ORDER BY slow ASC, unmeasured ASC, priority_order ASC/,
    );
    assert.match(
      query,
      /\(pubdate \+ extract\(epoch FROM now\(\)\)::bigint\) \/ 2/,
    );
    // Plain DESC matches the (is_filtered, pubdate DESC) index; NULLS LAST would not.
    assert.match(query, /video\.pubdate IS NOT NULL/);
    assert.match(query, /ORDER BY video\.pubdate DESC, video\.aid DESC/);
    assert.deepEqual(values, [accounts * 1_000, ["5", "6"], 60]);
  }
});

async function synchronize(observed: bigint[], changed: string[]) {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      const rows = sql.includes("FOR UPDATE")
        ? changed.map((aid) => ({ aid }))
        : [];
      return { rowCount: rows.length, rows };
    },
    release() {},
  };
  await syncWatchLaterSnapshot(
    {
      async connect() {
        return client;
      },
    } as Pool,
    7n,
    observed,
    [{ aid: 1n, pidV2: 22 }],
    [{ aid: 1n, tidV2: 2022 }],
  );
  return queries;
}

test("complete snapshots synchronize one UID without creating remote-only state", async () => {
  const queries = await synchronize([1n], ["1"]);
  const sql = queries.map((query) => query.sql);
  const enrichmentIndex = sql.findIndex((text) =>
    text.includes("UPDATE processed_videos"),
  );
  const membershipIndex = sql.findIndex((text) =>
    text.includes("UPDATE video_collection_state"),
  );
  assert.equal(sql[0], "BEGIN");
  assert.ok(enrichmentIndex > 0);
  assert.deepEqual(queries[enrichmentIndex]?.values, [
    ["1"],
    [22],
    [null],
    [2022],
  ]);
  assert.ok(enrichmentIndex < membershipIndex);
  assert.equal(sql[sql.length - 1], "COMMIT");
  assert.doesNotMatch(sql.join("\n"), /INSERT/);
});

test("snapshot synchronization locks and rewrites only changed rows, in aid order", async () => {
  const queries = await synchronize([1n, 2n], ["2", "9"]);
  const lock = queries.find((query) => query.sql.includes("FOR UPDATE"));
  const update = queries.find((query) =>
    query.sql.includes("UPDATE video_collection_state"),
  );
  assert.ok(lock && update);
  assert.match(
    lock.sql,
    /aid = ANY\(\$2::bigint\[\]\)\s+AND NOT \(\$1::bigint = ANY/,
  );
  assert.match(
    lock.sql,
    /aid <> ALL\(\$2::bigint\[\]\)\s+AND \$1::bigint = ANY/,
  );
  assert.match(lock.sql, /ORDER BY aid\s+FOR UPDATE/);
  assert.match(update.sql, /WHERE aid = ANY\(\$3::bigint\[\]\)/);
  assert.deepEqual(update.values, ["7", ["1", "2"], ["2", "9"]]);
});
