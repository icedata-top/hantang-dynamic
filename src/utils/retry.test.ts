import assert from "node:assert/strict";
import test from "node:test";
import { isDatabaseFailure, retryTransient } from "./retry";

test("retries transient failures and returns the successful result", async () => {
  let attempts = 0;
  const result = await retryTransient(
    async () => {
      attempts++;
      if (attempts < 3) {
        throw new Error("timeout exceeded when trying to connect");
      }
      return "ok";
    },
    3,
    0,
    "test",
  );

  assert.equal(result, "ok");
  assert.equal(attempts, 3);
});

test("does not retry non-transient failures", async () => {
  let attempts = 0;
  await assert.rejects(
    retryTransient(
      async () => {
        attempts++;
        throw new Error("VIDEO_DELETED:BV1test");
      },
      3,
      0,
      "test",
    ),
    /VIDEO_DELETED/,
  );
  assert.equal(attempts, 1);
});

test("tells database failures from errors that would happen again", () => {
  const failure = (code: string) =>
    isDatabaseFailure(Object.assign(new Error("query failed"), { code }));
  // Shutting down, unreachable, deadlock, disk full, out of memory, I/O error.
  for (const code of ["57P03", "08006", "40P01", "53100", "53200", "58030"]) {
    assert.equal(failure(code), true, code);
  }
  // Bad data, constraint violation, unknown column.
  for (const code of ["22021", "22P05", "23502", "42703"]) {
    assert.equal(failure(code), false, code);
  }
});
