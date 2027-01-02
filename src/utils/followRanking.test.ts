import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assignToAccounts,
  rankUploaders,
  type Uploader,
} from "./followRanking";

const now = 1_800_000_000;
const uploader = (
  mid: string,
  uploads: number,
  extra: Partial<Uploader> = {},
): Uploader => ({
  mid,
  name: mid,
  fans: 100,
  videos: Array.from({ length: uploads }, (_, i) => ({
    pubdate: now - i * 86400,
    evidence: "named",
    collected: true,
  })),
  ...extra,
});
const options = {
  followed: new Set(["9"]),
  catalogueMonths: 6,
  now,
};

test("uploaders whose videos have been missed come first", () => {
  const { list, funnel } = rankUploaders(
    [
      uploader("1", 30),
      uploader("2", 6, { catalogue: { wanted: 12, missed: 10 } }),
      uploader("3", 6, { catalogue: { wanted: 100, missed: 0 } }),
      uploader("4", 1),
      uploader("5", 6, { fans: 50 }),
      uploader("9", 6),
    ],
    options,
  );
  assert.deepEqual(
    list.map((u) => u.mid),
    ["2", "1", "3"],
  );
  assert.equal(list[0].monthly, 2);
  // An uploader the catalogue lacks gets the share of those it has.
  assert.equal(list[1].missShare, 10 / 112);
  assert.deepEqual(funnel, {
    candidates: 6,
    fewFans: 1,
    fewChinese: 1,
    lowShare: 0,
    lowRecentShare: 0,
    alreadyFollowed: 1,
    listed: 3,
  });
});

test("accounts get no uploader twice and no more than their room", () => {
  const list = ["a", "b", "c", "d", "e"].map((mid) => ({ mid }));
  const assigned = assignToAccounts(list, [
    { uid: "x", room: 1 },
    { uid: "y", room: 3 },
    { uid: "z", room: 0 },
  ]);
  assert.deepEqual(
    [...assigned].map(([uid, l]) => [uid, l.map((u) => u.mid).join("")]),
    [
      ["x", "a"],
      ["y", "bcd"],
      ["z", ""],
    ],
  );
});
