import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountAuthError } from "../api/client";
import {
  type FollowJob,
  type FollowPause,
  followList,
  relationSession,
} from "./followRunner";

const mids = Array.from({ length: 160 }, (_, i) => String(i));

type Answer = (
  batch: string[],
  follow: (mids: string[]) => void,
) => { code: number; message?: string; failedMids?: string[] };

const followAll: Answer = (batch, follow) => {
  follow(batch);
  return { code: 0 };
};

/** Runs the list against an account that answers its batches in turn. */
async function run(answers: Answer[], limit = 4000, pause?: FollowPause) {
  const followed = new Set<string>();
  const recorded: string[] = [];
  const sent: string[][] = [];
  const sleeps: number[] = [];
  const saved: Array<FollowPause | undefined> = [];
  /** Batches sent before each wait. */
  const sentBefore: number[] = [];
  const job: FollowJob = {
    label: "test",
    mids,
    limit,
    listFollowed: async () => ({
      followed: new Set(followed),
      own: followed.size,
    }),
    follow: async (batch) => {
      const answer = answers[sent.length] ?? followAll;
      sent.push(batch);
      const result = answer(batch, (list) => {
        for (const mid of list) followed.add(mid);
      });
      return { message: "", failedMids: [], ...result };
    },
    refused: new Set(),
    recordRefused: (list) => recorded.push(...list),
    pause,
    savePause: (value) => saved.push(value),
    retryMs: 1000,
    batchMs: () => 1,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (ms > 1) sentBefore.push(sent.length);
    },
  };
  const outcome = await followList(job);
  const waits = sleeps.filter((ms) => ms > 1);
  return { outcome, followed, recorded, sent, waits, saved, sentBefore };
}

const HOUR = 3600_000;

for (const code of [22015, -412, -509, -799]) {
  test(`code ${code} is waited out and the rest is followed`, async () => {
    const result = await run([
      followAll,
      () => ({ code }),
      () => ({ code }),
      followAll,
    ]);
    assert.equal(result.outcome, "done");
    assert.equal(result.followed.size, mids.length);
    assert.deepEqual(result.waits, [4 * HOUR, 24 * HOUR]);
  });
}

test("risk control thrown by the client is waited out", async () => {
  const result = await run([
    () => {
      throw new AccountAuthError(-352, "test", "risk");
    },
  ]);
  assert.equal(result.outcome, "done");
  assert.deepEqual(result.waits, [4 * HOUR]);
});

test("a network failure is retried and a dead login stops", async () => {
  const retried = await run([
    () => {
      throw new Error("ECONNRESET");
    },
  ]);
  assert.equal(retried.outcome, "done");
  assert.deepEqual(retried.waits, [1000]);

  const dead = await run([
    () => {
      throw new AccountAuthError(-101, "test", "not logged in");
    },
  ]);
  assert.equal(dead.outcome, "auth");
});

test("failures count against uploaders only once a later batch gets through", async () => {
  const oneFails: Answer = (batch, follow) => {
    follow(batch.slice(1));
    return { code: 0, failedMids: batch.slice(0, 1) };
  };
  const passing = await run([oneFails, followAll]);
  assert.deepEqual(passing.recorded, ["0"]);

  // The second batch runs into a limit: 20 get through, then nobody.
  const nobody: Answer = (batch) => ({ code: 0, failedMids: batch });
  const limited = await run([
    followAll,
    (batch, follow) => {
      follow(batch.slice(0, 20));
      return { code: 0, failedMids: batch.slice(20) };
    },
    nobody,
    nobody,
    nobody,
    nobody,
  ]);
  // However long it refuses, the list is not given up.
  assert.equal(limited.outcome, "done");
  assert.equal(limited.followed.size, mids.length);
  assert.deepEqual(limited.recorded, []);
  assert.deepEqual(limited.waits, [4 * HOUR, 24 * HOUR, 24 * HOUR, 24 * HOUR]);
  assert.deepEqual(
    limited.saved.map((pause) => pause?.count),
    [1, 2, 3, 4, undefined],
  );
  // After a wait the uploaders that failed are tried again.
  assert.equal(limited.sent[3][0], "70");
});

test("a new run waits out the pause it was in before it sends anything", async () => {
  const result = await run([() => ({ code: 22015 })], 4000, {
    until: Date.now() + HOUR,
    count: 1,
  });
  assert.equal(result.sentBefore[0], 0);
  assert.ok(result.waits[0] > HOUR - 60_000 && result.waits[0] <= HOUR);
  // It counts on from the earlier waits.
  assert.deepEqual(result.waits.slice(1), [24 * HOUR]);
});

test("the account is filled no further than the limit", async () => {
  const result = await run([], 60);
  assert.equal(result.followed.size, 60);
  assert.equal(result.outcome, "done");
});

test("the following limit and unknown codes stop the run", async () => {
  assert.equal((await run([() => ({ code: 22009 })])).outcome, "limit");
  assert.equal((await run([() => ({ code: -400 })])).outcome, "refused");
});

test("a session reads the cookie file as it is and never writes it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "follow-session-"));
  try {
    const path = join(directory, "cookies.txt");
    const cookies = (csrf: string) =>
      ["SESSDATA", "bili_jct"]
        .map(
          (name) =>
            `.bilibili.com\tTRUE\t/\tFALSE\t0\t${name}\t${name === "bili_jct" ? csrf : "x"}`,
        )
        .join("\n");
    writeFileSync(
      join(directory, "state-1.json"),
      JSON.stringify({
        biliTicket: "t",
        ticketExpiresAt: Date.now() / 1000 + 86400,
      }),
    );
    writeFileSync(path, cookies("old"));
    assert.equal(relationSession(path, "1", directory).csrf, "old");

    writeFileSync(path, cookies("new"));
    const { client, csrf } = relationSession(path, "1", directory);
    assert.equal(csrf, "new");
    client.defaults.adapter = async (request) => ({
      data: { code: 0 },
      status: 200,
      statusText: "OK",
      headers: { "set-cookie": ["bili_jct=other; Domain=bilibili.com"] },
      config: request,
    });
    await client.post("/batch/modify", "");
    assert.equal(readFileSync(path, "utf-8"), cookies("new"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
