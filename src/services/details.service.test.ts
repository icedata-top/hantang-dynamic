import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import axios, { type AxiosAdapter, AxiosError } from "axios";
import type { Pool } from "pg";
import {
  playerClient,
  webInterfaceClient,
  webInterfaceDirectClient,
} from "../api/client";
import { config } from "../config";
import { Database } from "../database";
import { markVideoProcessedWithCollectionState } from "../database/videos";
import type { BiliDynamicCard } from "../types";
import type {
  BiliVideoDetailDataForProcessing,
  RecommendedVideo,
} from "../types/bilibili/video";
import type { VideoData } from "../types/models/video";
import { DetailsService } from "./details.service";

const video: VideoData = {
  aid: 42n,
  bvid: "BV1test",
  user_id: 7n,
  type_id: 3,
  tid_v2: 2022,
  title: "eligible video",
  description: "",
  pic: "",
  tag: "",
  pubdate: 1_700_000_000,
  ctime: 1_700_000_000,
};

interface ProcessedVideoResult {
  video: VideoData | null;
}

test("newly processed eligible videos persist with collection state", async () => {
  const database = Database.getInstance();
  const originalPersist = database.markVideoProcessedWithCollectionState;
  const originalMetadataUpdate = database.updateProcessedVideoMetadata;
  const originalPidV2Names = database.upsertPidV2Names;
  let persisted: { video: VideoData; filtered: boolean } | undefined;
  let relatedMetadata: ReadonlyArray<{
    aid: bigint;
    pidV2?: number;
    cover43?: string;
  }> = [];
  let pidV2Names: ReadonlyArray<{ pidV2: number; name: string }> = [];
  database.markVideoProcessedWithCollectionState = async (
    persistedVideo,
    filtered,
  ) => {
    persisted = { video: persistedVideo, filtered };
  };
  database.updateProcessedVideoMetadata = async (metadata) => {
    relatedMetadata = metadata;
    return metadata.length;
  };
  database.upsertPidV2Names = async (names) => {
    pidV2Names = names;
    return names.length;
  };

  try {
    const service = new DetailsService();
    const processResolved = Reflect.get(service, "processResolvedVideoData");
    assert.equal(typeof processResolved, "function");
    const result = await Reflect.apply(processResolved, service, [
      video,
      [
        {
          aid: 50,
          pid_v2: 33,
          pid_name_v2: "related category",
        } as RecommendedVideo,
        { aid: 51, cover43: "https://cover/51" } as RecommendedVideo,
      ],
      { processRelated: false },
    ]);

    assert.equal((result as ProcessedVideoResult).video, video);
    assert.deepEqual(persisted, { video, filtered: true });
    assert.deepEqual(relatedMetadata, [
      { aid: 50n, pidV2: 33, cover43: undefined },
      { aid: 51n, pidV2: undefined, cover43: "https://cover/51" },
    ]);
    assert.deepEqual(pidV2Names, [{ pidV2: 33, name: "related category" }]);
  } finally {
    database.markVideoProcessedWithCollectionState = originalPersist;
    database.updateProcessedVideoMetadata = originalMetadataUpdate;
    database.upsertPidV2Names = originalPidV2Names;
  }
});

test("new related videos persist pid_v2 supplied by the parent response", async () => {
  const database = Database.getInstance();
  const originalHasProcessedVideoById = database.hasProcessedVideoById;
  const originalHasProcessedVideo = database.hasProcessedVideo;
  const originalPersist = database.markVideoProcessedWithCollectionState;
  const originalMetadataUpdate = database.updateProcessedVideoMetadata;
  const originalPidV2Names = database.upsertPidV2Names;
  const originalAddDiscoveredUser = database.addDiscoveredUser;
  const persisted: VideoData[] = [];

  database.hasProcessedVideoById = async () => false;
  database.hasProcessedVideo = async () => false;
  database.markVideoProcessedWithCollectionState = async (videoData) => {
    persisted.push({ ...videoData });
  };
  database.updateProcessedVideoMetadata = async () => 0;
  database.upsertPidV2Names = async () => 0;
  database.addDiscoveredUser = async () => undefined;

  const detail = (
    aid: bigint,
    bvid: string,
    related: RecommendedVideo[] = [],
  ) =>
    ({
      View: {
        aid,
        bvid,
        owner: { mid: 7n },
        tid: 3,
        title: bvid,
        desc: "",
        dynamic: "",
        pic: "",
        pubdate: 1,
        ctime: 1,
        copyright: 1,
        duration: 1,
        videos: 1,
        state: 0,
        cid: 1,
      },
      Card: {
        card: { mid: 7n, name: "owner", face: "", fans: 0 },
      },
      Related: related,
    }) as unknown as BiliVideoDetailDataForProcessing;

  const related = {
    aid: 50,
    bvid: "BV1related",
    pid_v2: 33,
    cover43: "https://cover/related",
    owner: { mid: 8, name: "related owner", face: "" },
    pubdate: 2,
    pic: "",
    title: "related",
    stat: { view: 0 },
  } as unknown as RecommendedVideo;

  try {
    const service = new DetailsService();
    const source = await service.processFetchedVideoDetail(
      "BV1source",
      detail(42n, "BV1source", [related]),
      {
        processRelated: true,
        storeOwner: false,
      },
    );
    assert.equal(source.relatedVideos.length, 1);

    Reflect.set(service, "fetchVideoDetails", async () =>
      detail(50n, "BV1related"),
    );
    await service.processVideo(source.relatedVideos[0].dynamic, {
      pidV2: source.relatedVideos[0].pidV2,
      cover43: source.relatedVideos[0].cover43,
      processRelated: false,
      skipCacheCheck: true,
    });

    assert.equal(persisted.length, 2);
    assert.equal(persisted[1].bvid, "BV1related");
    assert.equal(persisted[1].pid_v2, 33);
    assert.equal(persisted[1].cover43, "https://cover/related");
  } finally {
    database.hasProcessedVideoById = originalHasProcessedVideoById;
    database.hasProcessedVideo = originalHasProcessedVideo;
    database.markVideoProcessedWithCollectionState = originalPersist;
    database.updateProcessedVideoMetadata = originalMetadataUpdate;
    database.upsertPidV2Names = originalPidV2Names;
    database.addDiscoveredUser = originalAddDiscoveredUser;
  }
});

test("authoritative detail results carry BVID and AID identities to terminal persistence", async (t) => {
  t.mock.method(playerClient, "get", async () => ({ data: { code: -404 } }));
  const database = Database.getInstance();
  const originalMarkVideoDeleted = database.markVideoDeleted;
  const identities: unknown[] = [];
  database.markVideoDeleted = async (identity) => {
    identities.push(identity);
    return 42n;
  };

  try {
    const service = new DetailsService();
    const authoritativeCodes = [404, -404, 62002, 62004, 62012];
    for (const code of authoritativeCodes) {
      await service.processVideoApiCode(
        "BV1authoritative",
        code,
        "unavailable",
      );
      await service.processVideoApiCode(
        113_646_663_373_638,
        code,
        "unavailable",
      );
    }

    assert.deepEqual(identities, [
      { type: "bvid", bvid: "BV1authoritative" },
      { type: "aid", aid: 113_646_663_373_638n },
      { type: "bvid", bvid: "BV1authoritative" },
      { type: "aid", aid: 113_646_663_373_638n },
      { type: "bvid", bvid: "BV1authoritative" },
      { type: "aid", aid: 113_646_663_373_638n },
      { type: "bvid", bvid: "BV1authoritative" },
      { type: "aid", aid: 113_646_663_373_638n },
      { type: "bvid", bvid: "BV1authoritative" },
      { type: "aid", aid: 113_646_663_373_638n },
    ]);
  } finally {
    database.markVideoDeleted = originalMarkVideoDeleted;
  }
});

/** A 404 from the detail lookup, with the page list answering `pageList`. */
function notFound(
  t: TestContext,
  pageList: () => number,
  marked: VideoData | null = null,
) {
  const database = Database.getInstance();
  const lookups: unknown[] = [];
  const deleted: unknown[] = [];
  const unmarked: unknown[] = [];
  t.mock.method(
    playerClient,
    "get",
    async (url: string, options: { params: unknown }) => {
      lookups.push([url, options.params]);
      return { data: { code: pageList() } };
    },
  );
  t.mock.method(database, "markVideoDeleted", async (identity: unknown) => {
    deleted.push(identity);
  });
  t.mock.method(database, "getMarkedVideo", async () => marked);
  t.mock.method(
    database,
    "unmarkVideo",
    async (stored: VideoData, passes: boolean) => {
      unmarked.push([stored.aid, passes]);
    },
  );
  return {
    lookups,
    deleted,
    unmarked,
    run: () => new DetailsService().processVideoApiCode("BV1x", -404, "404"),
  };
}

test("a 404 marks a video deleted only when its page list is gone too", async (t) => {
  const gone = notFound(t, () => -404);
  await gone.run();
  assert.deepEqual(gone.lookups, [["/pagelist", { bvid: "BV1x" }]]);
  assert.deepEqual(gone.deleted, [{ type: "bvid", bvid: "BV1x" }]);
});

test("a 404 marks nothing when the page list gives no answer", async (t) => {
  for (const answer of [
    () => -412,
    () => {
      throw new Error("timeout");
    },
  ]) {
    const unsure = notFound(t, answer, video);
    await unsure.run();
    assert.deepEqual(unsure.deleted, []);
    assert.deepEqual(unsure.unmarked, []);
    t.mock.restoreAll();
  }
});

test("a marked video that exists is unmarked and judged on its stored text", async (t) => {
  const { traceRequiredTidV2 } = config.processing.filtering;
  const blacklist = config.processing.filtering.contentBlacklist;
  t.after(() => {
    config.processing.filtering.contentBlacklist = blacklist;
  });
  config.processing.filtering.contentBlacklist = ["forbidden"];
  assert.ok(!traceRequiredTidV2.includes(video.tid_v2 ?? 0));
  const cases = [
    { stored: video, unmarked: [[42n, true]] },
    { stored: { ...video, title: "forbidden" }, unmarked: [[42n, false]] },
    { stored: { ...video, title: "" }, unmarked: [[42n, false]] },
    { stored: null, unmarked: [] },
  ];
  for (const { stored, unmarked } of cases) {
    const hidden = notFound(t, () => 0, stored);
    await hidden.run();
    assert.deepEqual(hidden.unmarked, unmarked);
    assert.deepEqual(hidden.deleted, []);
    t.mock.restoreAll();
  }
});

test("non-authoritative API codes do not enter terminal persistence", async () => {
  const database = Database.getInstance();
  const originalMarkVideoDeleted = database.markVideoDeleted;
  let markedDeleted = false;
  database.markVideoDeleted = async () => {
    markedDeleted = true;
    return 42n;
  };

  try {
    const service = new DetailsService();
    await assert.rejects(
      service.processVideoApiCode("BV1transient", -412, "risk control"),
      /API Error: code -412/,
    );
    assert.equal(markedDeleted, false);
  } finally {
    database.markVideoDeleted = originalMarkVideoDeleted;
  }
});

test("detail metadata retains recognized ordinary and topic TAGs", async () => {
  const service = new DetailsService();
  const detailData = {
    View: {
      aid: 42n,
      bvid: "BV1test",
      owner: { mid: 7n },
      tid: 3,
      title: "video",
      desc: "",
      dynamic: "",
      pic: "",
      pubdate: 1,
      ctime: 1,
      copyright: 1,
      duration: 1,
      videos: 1,
      state: 0,
      cid: 1,
      mission_id: 99,
    },
    Card: { card: {} },
    Tags: [
      { tag_id: 12, tag_name: "topic", tag_type: "topic" },
      { tag_id: 11, tag_name: "channel", tag_type: "old_channel" },
      { tag_id: 20, tag_name: "song", tag_type: "bgm" },
      { tag_id: 30, tag_name: "future", tag_type: "future_type" },
      { tag_id: 0, tag_name: "legacy-name" },
      { tag_id: 10, tag_name: "ordinary" },
    ],
  } as unknown as BiliVideoDetailDataForProcessing;

  const { videoData } = await service.processVideoDetailResponse(detailData, {
    storeOwner: false,
  });

  assert.equal(videoData.mission_id, 99n);
  assert.equal(videoData.tag, "ordinary;channel;topic;legacy-name");
  assert.deepEqual(videoData.tag_new, [
    "ordinary",
    "channel",
    "topic",
    "legacy-name",
  ]);
  assert.deepEqual(videoData.tagSnapshot, [
    { tagId: 10n, tagName: "ordinary" },
    { tagId: 11n, tagName: "channel" },
    { tagId: 12n, tagName: "topic" },
  ]);
});

test("tag parsing retains valid items when another item is malformed", async () => {
  const service = new DetailsService();
  const base = {
    View: {
      aid: 42n,
      bvid: "BV1test",
      owner: { mid: 7n },
      tid: 3,
      title: "video",
      desc: "",
      dynamic: "",
      pic: "",
      pubdate: 1,
      ctime: 1,
      copyright: 1,
      duration: 1,
      videos: 1,
      state: 0,
      cid: 1,
    },
    Card: { card: {} },
  };
  const { videoData } = await service.processVideoDetailResponse(
    {
      ...base,
      Tags: [
        { tag_id: 12, tag_name: "topic", tag_type: "topic" },
        { tag_id: "bad", tag_name: "fallback" },
        { tag_id: 10, tag_name: "ordinary" },
        { tag_id: 11, tag_name: 42 },
        null,
      ],
    } as unknown as BiliVideoDetailDataForProcessing,
    { storeOwner: false },
  );

  assert.equal(videoData.tag, "ordinary;topic;fallback");
  assert.deepEqual(videoData.tag_new, ["ordinary", "topic", "fallback"]);
  assert.deepEqual(videoData.tagSnapshot, [
    { tagId: 10n, tagName: "ordinary" },
    { tagId: 12n, tagName: "topic" },
  ]);

  const malformedOnly = await service.processVideoDetailResponse(
    {
      ...base,
      Tags: [null, { tag_id: 11, tag_name: 42 }],
    } as unknown as BiliVideoDetailDataForProcessing,
    { storeOwner: false },
  );
  assert.equal(malformedOnly.videoData.tagSnapshot, undefined);
});

test("equivalent tag responses produce the same stored order", async () => {
  const service = new DetailsService();
  const base = {
    View: {
      aid: 42n,
      bvid: "BV1test",
      owner: { mid: 7n },
      tid: 3,
      title: "video",
      desc: "",
      dynamic: "",
      pic: "",
      pubdate: 1,
      ctime: 1,
      copyright: 1,
      duration: 1,
      videos: 1,
      state: 0,
      cid: 1,
    },
    Card: { card: {} },
  };
  const tags = [
    { tag_id: 30, tag_name: "third" },
    { tag_name: "fallback-b" },
    { tag_id: 10, tag_name: "first" },
    { tag_name: "fallback-a" },
  ];

  const first = await service.processVideoDetailResponse(
    { ...base, Tags: tags } as unknown as BiliVideoDetailDataForProcessing,
    { storeOwner: false },
  );
  const second = await service.processVideoDetailResponse(
    {
      ...base,
      Tags: [...tags].reverse(),
    } as unknown as BiliVideoDetailDataForProcessing,
    { storeOwner: false },
  );

  assert.equal(first.videoData.tag, "first;third;fallback-a;fallback-b");
  assert.equal(second.videoData.tag, first.videoData.tag);
  assert.deepEqual(second.videoData.tag_new, first.videoData.tag_new);
  assert.deepEqual(second.videoData.tagSnapshot, first.videoData.tagSnapshot);
});

test("an empty detail TAG array is an authoritative empty snapshot", async () => {
  const service = new DetailsService();
  const detailData = {
    View: {
      aid: 42n,
      bvid: "BV1test",
      owner: { mid: 7n },
      tid: 3,
      title: "video",
      desc: "",
      dynamic: "",
      pic: "",
      pubdate: 1,
      ctime: 1,
      copyright: 1,
      duration: 1,
      videos: 1,
      state: 0,
      cid: 1,
    },
    Card: { card: {} },
    Tags: [],
  } as unknown as BiliVideoDetailDataForProcessing;

  const { videoData } = await service.processVideoDetailResponse(detailData, {
    storeOwner: false,
  });

  assert.equal(videoData.tag, "");
  assert.deepEqual(videoData.tag_new, []);
  assert.deepEqual(videoData.tagSnapshot, []);
});

test("processVideo retries a transient failure across the whole pipeline", async () => {
  const service = new DetailsService();
  let attempts = 0;
  Reflect.set(service, "processVideoById", async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error("timeout exceeded when trying to connect");
    }
    return { video, relatedVideos: [] };
  });
  const dynamic = {
    desc: { type: 8, bvid: "BV1test", dynamic_id: 1, dynamic_id_str: "1" },
  } as unknown as BiliDynamicCard;
  const originalWait = config.application.apiWaitTime;
  config.application.apiWaitTime = 0;

  try {
    const result = await service.processVideo(dynamic);

    assert.equal(attempts, 2);
    assert.equal(result.video, video);
  } finally {
    config.application.apiWaitTime = originalWait;
  }
});

test("a retried pipeline still reports a video it already persisted", async () => {
  const database = Database.getInstance();
  const originalHasProcessedVideoById = database.hasProcessedVideoById;
  const originalHasProcessedVideo = database.hasProcessedVideo;
  const originalPersist = database.markVideoProcessedWithCollectionState;
  const originalMetadataUpdate = database.updateProcessedVideoMetadata;
  const originalPidV2Names = database.upsertPidV2Names;
  const originalAddDiscoveredUser = database.addDiscoveredUser;
  let persistAttempts = 0;

  // The write commits, then the connection dies before the reply arrives.
  database.hasProcessedVideoById = async () => persistAttempts > 0;
  database.hasProcessedVideo = async () => false;
  database.markVideoProcessedWithCollectionState = async () => {
    persistAttempts++;
    if (persistAttempts === 1) {
      throw new Error("connection terminated unexpectedly");
    }
  };
  database.updateProcessedVideoMetadata = async () => 0;
  database.upsertPidV2Names = async () => 0;
  database.addDiscoveredUser = async () => undefined;

  const detailData = {
    View: {
      aid: video.aid,
      bvid: video.bvid,
      owner: { mid: video.user_id },
      tid: video.type_id,
      tid_v2: video.tid_v2,
      title: video.title,
      desc: video.description,
      dynamic: "",
      pic: video.pic,
      pubdate: video.pubdate,
      ctime: video.ctime,
      copyright: 1,
      duration: 1,
      videos: 1,
      state: 0,
      cid: 1,
    },
    Card: { card: { mid: video.user_id, name: "owner", face: "", fans: 0 } },
    Related: [],
  } as unknown as BiliVideoDetailDataForProcessing;

  const originalWait = config.application.apiWaitTime;
  config.application.apiWaitTime = 0;

  try {
    const service = new DetailsService();
    Reflect.set(service, "fetchVideoDetails", async () => detailData);

    const result = await service.processVideoById(video.bvid, {
      processRelated: false,
    });

    assert.equal(persistAttempts, 2);
    assert.equal(result.video?.bvid, video.bvid);
  } finally {
    config.application.apiWaitTime = originalWait;
    database.hasProcessedVideoById = originalHasProcessedVideoById;
    database.hasProcessedVideo = originalHasProcessedVideo;
    database.markVideoProcessedWithCollectionState = originalPersist;
    database.updateProcessedVideoMetadata = originalMetadataUpdate;
    database.upsertPidV2Names = originalPidV2Names;
    database.addDiscoveredUser = originalAddDiscoveredUser;
  }
});

for (const proxy of [true, false]) {
  test(`processVideo reports a transport failure when ${proxy ? "the proxy" : "the direct client"} never answers`, async () => {
    const database = Database.getInstance();
    const originalHasProcessed = database.hasProcessedVideoById;
    const originalProxyAdapter = webInterfaceClient.defaults.adapter;
    const originalDirectAdapter = webInterfaceDirectClient.defaults.adapter;
    const originalProxyUrl = config.bilibili.apiProxyUrl;
    const originalWait = config.application.apiWaitTime;
    const originalRetries = config.application.apiRetryTimes;
    const originalPost = axios.post;
    const calls = { proxy: 0, direct: 0 };
    const timeout =
      (side: "proxy" | "direct"): AxiosAdapter =>
      async (request) => {
        calls[side]++;
        throw new AxiosError("timeout", "ECONNABORTED", request);
      };
    // A request without a valid ticket asks Bilibili for one; keep that offline.
    axios.post = (async () => ({
      data: {
        code: 0,
        data: {
          ticket: "t",
          created_at: Math.floor(Date.now() / 1000),
          ttl: 259200,
        },
      },
    })) as typeof axios.post;
    database.hasProcessedVideoById = async () => false;
    webInterfaceClient.defaults.adapter = timeout("proxy");
    webInterfaceDirectClient.defaults.adapter = timeout("direct");
    config.bilibili.apiProxyUrl = proxy
      ? "https://proxy.example.test"
      : undefined;
    config.application.apiWaitTime = 0;
    config.application.apiRetryTimes = 1;
    const originalConsole = { error: console.error, warn: console.warn };
    console.error = () => {};
    console.warn = () => {};

    try {
      const service = new DetailsService({
        webInterfaceClient: webInterfaceDirectClient,
      });
      const result = await service.processVideo({
        desc: { type: 8, bvid: "BV1down", dynamic_id: 1, dynamic_id_str: "1" },
      } as unknown as BiliDynamicCard);

      assert.equal(result.failed, true);
      assert.equal(result.transportFailure, true);
      assert.equal(calls.direct, proxy ? 0 : 2);
    } finally {
      console.error = originalConsole.error;
      console.warn = originalConsole.warn;
      axios.post = originalPost;
      database.hasProcessedVideoById = originalHasProcessed;
      webInterfaceClient.defaults.adapter = originalProxyAdapter;
      webInterfaceDirectClient.defaults.adapter = originalDirectAdapter;
      config.bilibili.apiProxyUrl = originalProxyUrl;
      config.application.apiWaitTime = originalWait;
      config.application.apiRetryTimes = originalRetries;
    }
  });
}

test("matched songs reach the filter and not the stored row", async () => {
  const database = Database.getInstance();
  const original = database.markVideoProcessedWithCollectionState;
  const filtering = config.processing.filtering;
  const savedZones = filtering.traceRequiredTidV2;
  const written: unknown[] = [];
  let verdict: boolean | undefined;
  const pool = {
    connect: async () => ({
      query: async (_sql: string, values?: unknown[]) => {
        written.push(...(values ?? []));
        return { rows: [{ aid: "42" }], rowCount: 1 };
      },
      release: () => {},
    }),
  } as unknown as Pool;
  database.markVideoProcessedWithCollectionState = async (stored, filtered) => {
    verdict = filtered;
    await markVideoProcessedWithCollectionState(pool, stored, filtered);
  };
  filtering.traceRequiredTidV2 = [2037];
  const detailData = (tags: unknown[]) =>
    ({
      View: {
        aid: 42n,
        bvid: "BV1test",
        owner: { mid: 7n },
        tid: 47,
        tid_v2: 2037,
        title: "【手书】短动画",
        desc: "",
        pic: "",
        pubdate: 1,
        ctime: 1,
        copyright: 1,
      },
      Card: { card: {} },
      Tags: [
        {
          tag_type: "old_channel",
          tag_id: 608,
          tag_name: "手书",
          jump_url: "",
          music_id: "",
        },
        ...tags,
      ],
    }) as unknown as BiliVideoDetailDataForProcessing;
  const matchedSong = {
    tag_type: "bgm",
    tag_id: 0,
    tag_name: "发现《超主人公》",
    jump_url: "",
    music_id: "MA495526188006016968",
  };

  try {
    const service = new DetailsService();
    const options = {
      storeOwner: false,
      processRelated: false,
      enrichRelatedMetadata: false,
    };
    await service.processFetchedVideoDetail(42, detailData([]), options);
    assert.equal(verdict, false);
    written.length = 0;

    await service.processFetchedVideoDetail(
      42,
      detailData([matchedSong]),
      options,
    );
    assert.equal(verdict, true);
    assert.ok(written.includes("手书"));
    assert.doesNotMatch(
      JSON.stringify(written, (_, v) => (typeof v === "bigint" ? `${v}` : v)),
      /超主人公/,
    );
  } finally {
    filtering.traceRequiredTidV2 = savedZones;
    database.markVideoProcessedWithCollectionState = original;
  }
});
