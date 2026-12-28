import assert from "node:assert/strict";
import test from "node:test";
import type { VideoData } from "../types";

async function load() {
  process.env.SESSDATA ??= "test";
  process.env.BILIBILI_UID ??= "1";
  const { config } = await import("../config");
  const { filterVideo } = await import("./filter");
  return { config, filterVideo };
}

type Rules = {
  typeIds?: number[];
  tidV2?: number[];
  copyrightTypes?: number[];
  contentKeywords?: string[];
  contentBlacklist?: string[];
  contentBlacklistUnlessSingerNamed?: string[];
  traceRequiredTidV2?: number[];
  traceRequiredTypeIds?: number[];
};

async function passes(rules: Rules, videoData: VideoData): Promise<boolean> {
  const { config, filterVideo } = await load();
  const video = config.whitelist.video as Record<string, unknown>;
  const filtering = config.processing.filtering as Record<string, unknown>;
  const saved = {
    typeIds: video.typeIds,
    tidV2: video.tidV2,
    copyrightTypes: video.copyrightTypes,
    contentKeywords: video.contentKeywords,
    contentBlacklist: filtering.contentBlacklist,
    contentBlacklistUnlessSingerNamed:
      filtering.contentBlacklistUnlessSingerNamed,
    traceRequiredTidV2: filtering.traceRequiredTidV2,
    traceRequiredTypeIds: filtering.traceRequiredTypeIds,
  };
  video.typeIds = rules.typeIds ?? [];
  video.tidV2 = rules.tidV2 ?? [];
  video.copyrightTypes = rules.copyrightTypes ?? [];
  video.contentKeywords = rules.contentKeywords ?? [];
  filtering.contentBlacklist = rules.contentBlacklist ?? [];
  filtering.contentBlacklistUnlessSingerNamed =
    rules.contentBlacklistUnlessSingerNamed ?? [];
  filtering.traceRequiredTidV2 = rules.traceRequiredTidV2 ?? [];
  filtering.traceRequiredTypeIds = rules.traceRequiredTypeIds ?? [];
  try {
    return (await filterVideo(videoData)) !== null;
  } finally {
    video.typeIds = saved.typeIds;
    video.tidV2 = saved.tidV2;
    video.copyrightTypes = saved.copyrightTypes;
    video.contentKeywords = saved.contentKeywords;
    filtering.contentBlacklist = saved.contentBlacklist;
    filtering.contentBlacklistUnlessSingerNamed =
      saved.contentBlacklistUnlessSingerNamed;
    filtering.traceRequiredTidV2 = saved.traceRequiredTidV2;
    filtering.traceRequiredTypeIds = saved.traceRequiredTypeIds;
  }
}

function makeVideo(overrides: Partial<VideoData> = {}): VideoData {
  return {
    bvid: "BV1test",
    title: "title",
    description: "description",
    tag: "tag",
    type_id: 30,
    copyright: 1,
    ...overrides,
  } as VideoData;
}

test("type check: an empty type list admits every type", async () => {
  assert.equal(await passes({}, makeVideo({ type_id: 999 })), true);
});

test("type check: a listed type passes and an unlisted type is blocked", async () => {
  const rules = { typeIds: [30, 28] };
  assert.equal(await passes(rules, makeVideo({ type_id: 30 })), true);
  assert.equal(await passes(rules, makeVideo({ type_id: 999 })), false);
});

test("type check: a content keyword admits an unlisted type", async () => {
  const rules = { typeIds: [30], contentKeywords: ["Miku"] };
  assert.equal(
    await passes(rules, makeVideo({ type_id: 999, title: "初音MIKU曲" })),
    true,
  );
  assert.equal(
    await passes(rules, makeVideo({ type_id: 999, description: "miku" })),
    true,
  );
  assert.equal(
    await passes(rules, makeVideo({ type_id: 999, tag: "miku" })),
    true,
  );
  assert.equal(await passes(rules, makeVideo({ type_id: 999 })), false);
});

test("copyright check: an unlisted copyright is blocked unless a keyword matches", async () => {
  const rules = { copyrightTypes: [1], contentKeywords: ["miku"] };
  assert.equal(await passes(rules, makeVideo({ copyright: 1 })), true);
  assert.equal(await passes(rules, makeVideo({ copyright: 2 })), false);
  assert.equal(
    await passes(rules, makeVideo({ copyright: 2, title: "miku" })),
    true,
  );
  assert.equal(
    await passes(
      rules,
      makeVideo({ copyright: undefined as unknown as number }),
    ),
    true,
  );
});

test("copyright check: an empty copyright list admits every copyright", async () => {
  assert.equal(await passes({}, makeVideo({ copyright: 2 })), true);
  assert.equal(await passes({}, makeVideo({ copyright: 99 })), true);
});

test("blacklist: a matching keyword blocks even when every allowlist passes", async () => {
  const rules = {
    typeIds: [30],
    contentKeywords: ["miku"],
    contentBlacklist: ["Spam"],
  };
  assert.equal(await passes(rules, makeVideo()), true);
  assert.equal(await passes(rules, makeVideo({ title: "SPAM" })), false);
  assert.equal(
    await passes(rules, makeVideo({ type_id: 999, title: "miku spam" })),
    false,
  );
});

test("singer-exempt blacklist: only a description that names a singer is let through", async () => {
  const rules = { contentBlacklistUnlessSingerNamed: ["人声本家"] };
  const description = "人声本家：某歌手";
  for (const overrides of [
    { title: "人声本家 洛天依" },
    { title: "洛天依翻唱", tag: "人声本家" },
    { description },
    // A campaign name is no singer's name.
    { description, tag: "虚拟歌手创作赛" },
  ]) {
    assert.equal(
      await passes(rules, makeVideo(overrides)),
      false,
      JSON.stringify(overrides),
    );
  }
  for (const overrides of [
    { description, title: "洛天依翻唱" },
    { description, tag: "言和" },
    { description: `初音ミク ${description}` },
  ]) {
    assert.equal(
      await passes(rules, makeVideo(overrides)),
      true,
      JSON.stringify(overrides),
    );
  }
});

test("an empty tid_v2 list leaves the type check on type_ids for any tid_v2", async () => {
  const rules = { typeIds: [30], tidV2: [] };
  for (const tid_v2 of [undefined, 0, 2022, 2037]) {
    assert.equal(await passes(rules, makeVideo({ type_id: 30, tid_v2 })), true);
    assert.equal(
      await passes(rules, makeVideo({ type_id: 999, tid_v2 })),
      false,
    );
  }
});

test("tid_v2 list: a listed tid_v2 admits an unlisted type without a keyword", async () => {
  const rules = {
    typeIds: [30],
    tidV2: [2016, 2022],
    copyrightTypes: [1],
    contentKeywords: ["miku"],
  };
  for (const tid_v2 of [2016, 2022]) {
    assert.equal(
      await passes(rules, makeVideo({ type_id: 252, tid_v2 })),
      true,
    );
  }
  for (const tid_v2 of [2037, 0, undefined]) {
    assert.equal(
      await passes(rules, makeVideo({ type_id: 252, tid_v2 })),
      false,
    );
  }
});

test("tid_v2 list: a listed type passes whatever its tid_v2 is", async () => {
  const rules = { typeIds: [30], tidV2: [2016, 2022] };
  for (const tid_v2 of [2037, 0, undefined]) {
    assert.equal(await passes(rules, makeVideo({ type_id: 30, tid_v2 })), true);
  }
});

test("tid_v2 list: an empty type list still admits every type", async () => {
  const rules = { tidV2: [2016, 2022] };
  for (const tid_v2 of [2022, 2037, 0, undefined]) {
    assert.equal(
      await passes(rules, makeVideo({ type_id: 252, tid_v2 })),
      true,
    );
  }
});

test("tid_v2 list: copyright and blacklist still apply to a listed tid_v2", async () => {
  const rules = {
    typeIds: [30],
    tidV2: [2016],
    copyrightTypes: [1],
    contentBlacklist: ["spam"],
  };
  const video = { type_id: 252, tid_v2: 2016 };
  assert.equal(await passes(rules, makeVideo(video)), true);
  assert.equal(
    await passes(rules, makeVideo({ ...video, copyright: 2 })),
    false,
  );
  assert.equal(
    await passes(rules, makeVideo({ ...video, title: "spam" })),
    false,
  );
});

const TRACE_RULES = {
  traceRequiredTidV2: [2016, 2037],
  traceRequiredTypeIds: [28],
};

test("trace rule: tid_v2 decides the zone over type_id", async () => {
  assert.equal(
    await passes(TRACE_RULES, makeVideo({ type_id: 30, tid_v2: 2016 })),
    false,
  );
  assert.equal(
    await passes(TRACE_RULES, makeVideo({ type_id: 28, tid_v2: 2022 })),
    true,
  );
});

test("trace rule: type_id decides the zone when tid_v2 is missing or 0", async () => {
  for (const tid_v2 of [undefined, 0]) {
    assert.equal(
      await passes(TRACE_RULES, makeVideo({ type_id: 28, tid_v2 })),
      false,
    );
    assert.equal(
      await passes(TRACE_RULES, makeVideo({ type_id: 30, tid_v2 })),
      true,
    );
  }
});

test("trace rule: a video with a trace passes a listed zone", async () => {
  const video = { type_id: 28, tid_v2: 2016 };
  for (const overrides of [
    { title: "洛天依原创曲" },
    { title: "【人力】某角色唱歌" },
    { matchedSongs: ["超主人公"] },
    { title: "初音ミク 钢琴演奏" },
  ]) {
    assert.equal(
      await passes(TRACE_RULES, makeVideo({ ...video, ...overrides })),
      true,
      JSON.stringify(overrides),
    );
  }
});

test("trace rule: empty lists change nothing", async () => {
  for (const tid_v2 of [2016, 2022, 0, undefined]) {
    assert.equal(await passes({}, makeVideo({ type_id: 28, tid_v2 })), true);
  }
});
