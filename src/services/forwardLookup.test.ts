import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { CookieJar } from "tough-cookie";

// The lookup client reads its address at import time: configure a proxy and a
// global cookie file first, in a directory without a config.toml.
const directory = mkdtempSync(join(tmpdir(), "hantang-forward-lookup-"));
const globalCookieFile = join(directory, "global-cookies.txt");
const globalCookieText =
  ".bilibili.com\tTRUE\t/\tFALSE\t4102444800\tSESSDATA\tglobal-session\n";
writeFileSync(globalCookieFile, globalCookieText);
process.chdir(directory);
process.env.BILIBILI_API_PROXY_URL = "https://proxy.example.test";
delete process.env.BILIBILI_DYNAMIC_PROXY_URL;
process.env.BILIBILI_COOKIE_FILE = globalCookieFile;

const PROXY_DETAIL_URL =
  "https://proxy.example.test/x/polymer/web-dynamic/v1/detail";
const HOUR = 3600 * 1000;

async function load() {
  const [client, configModule, state, database, details, tracker] =
    await Promise.all([
      import("../api/client"),
      import("../config"),
      import("../core/state"),
      import("../database"),
      import("./details.service"),
      import("./tracker"),
    ]);
  return {
    dynamicDetailClient: client.dynamicDetailClient,
    config: configModule.config,
    StateManager: state.StateManager,
    db: database.Database.getInstance(),
    DetailsService: details.DetailsService,
    DynamicTracker: tracker.DynamicTracker,
  };
}

type Loaded = Awaited<ReturnType<typeof load>>;

function feedItem(id: string, type: string, bvid?: string) {
  return {
    id_str: id,
    type,
    modules: {
      module_author: {
        mid: 7,
        name: "forwarder",
        face: "avatar",
        pub_ts: String(Math.floor(Date.now() / 1000)),
      },
      ...(bvid ? { module_dynamic: { major: { archive: { bvid } } } } : {}),
    },
  };
}

/** A forward whose feed card does not embed the original's bvid. */
function forwardItem(id: string, originalId: string) {
  return {
    ...feedItem(id, "DYNAMIC_TYPE_FORWARD"),
    orig: feedItem(originalId, "DYNAMIC_TYPE_AV"),
  };
}

function answer(
  request: InternalAxiosRequestConfig,
  data: unknown,
  headers = {},
) {
  return {
    config: request,
    data,
    headers,
    status: 200,
    statusText: "OK",
  };
}

/** Keep WBI signing of the debug log line offline. */
function offline(t: TestContext, m: Loaded) {
  t.mock.method(m.StateManager.prototype, "isTicketValid", () => true);
  t.mock.method(m.StateManager.prototype, "isWbiKeysValid", () => true);
  t.mock.getter(m.StateManager.prototype, "imgKey", () => "0".repeat(32));
  t.mock.getter(m.StateManager.prototype, "subKey", () => "1".repeat(32));
  t.mock.method(m.db, "getCachedForwardBvid", async () => null);
  t.mock.method(m.db, "addDiscoveredUser", async () => {});
  t.mock.method(m.db, "saveDynamic", async () => {});
  t.mock.method(m.db, "getProcessedVideoIds", async () => new Set());
}

function setSession(jar: CookieJar, value: string) {
  jar.setCookieSync(
    `SESSDATA=${value}; Domain=.bilibili.com; Path=/`,
    "https://www.bilibili.com/",
  );
}

test("forward lookups go through the proxy with the account's current cookies and store none", async (t) => {
  const m = await load();
  offline(t, m);
  const { toDynamicCard } = await import("./dynamicCard");
  const jar = new CookieJar();
  setSession(jar, "first-session");
  const requests: Array<{ url: string; id: unknown; cookie: unknown }> = [];
  const originalAdapter = m.dynamicDetailClient.defaults.adapter;
  m.dynamicDetailClient.defaults.adapter = async (request) => {
    requests.push({
      url: `${request.baseURL}${request.url}`,
      id: request.params.id,
      cookie: request.headers.get("Cookie"),
    });
    return answer(
      request,
      {
        code: 0,
        data: { item: feedItem(request.params.id, "DYNAMIC_TYPE_AV", "BV1x") },
      },
      {
        "set-cookie": [
          "SESSDATA=from-response; Domain=.bilibili.com; Path=/",
          "buvid3=from-response; Path=/",
        ],
      },
    );
  };
  const service = new m.DetailsService({ lookupCookieJar: jar });
  t.mock.method(service, "processVideoById", async () => ({
    video: null,
    relatedVideos: [],
  }));
  try {
    const first = toDynamicCard(forwardItem("1101", "1102"));
    const second = toDynamicCard(forwardItem("1201", "1202"));
    assert.ok(first && second);
    await service.processVideo(first);
    // A cookie refresh updates the account's jar in place.
    setSession(jar, "refreshed-session");
    await service.processVideo(second);
  } finally {
    m.dynamicDetailClient.defaults.adapter = originalAdapter;
  }

  assert.deepEqual(requests, [
    { url: PROXY_DETAIL_URL, id: "1102", cookie: "SESSDATA=first-session" },
    { url: PROXY_DETAIL_URL, id: "1202", cookie: "SESSDATA=refreshed-session" },
  ]);
  // Response cookies reach neither the account's jar nor any cookie file.
  assert.equal(
    jar.getCookieStringSync("https://api.bilibili.com/"),
    "SESSDATA=refreshed-session",
  );
  assert.equal(jar.getCookieStringSync("https://proxy.example.test/"), "");
  assert.equal(readFileSync(globalCookieFile, "utf8"), globalCookieText);
});

test("a lookup that gets no answer is still a transport failure", async (t) => {
  const m = await load();
  offline(t, m);
  const { toDynamicCard } = await import("./dynamicCard");
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const originalApplication = { ...m.config.application };
  Object.assign(m.config.application, { apiRetryTimes: 1, apiWaitTime: 0 });
  const originalAdapter = m.dynamicDetailClient.defaults.adapter;
  let requests = 0;
  m.dynamicDetailClient.defaults.adapter = async (request) => {
    requests++;
    throw new AxiosError("timeout", "ECONNABORTED", request);
  };
  const service = new m.DetailsService({ lookupCookieJar: new CookieJar() });
  try {
    const card = toDynamicCard(forwardItem("1301", "1302"));
    assert.ok(card);
    const result = await service.processVideo(card);
    assert.equal(result.failed, true);
    assert.equal(result.transportFailure, true);
    assert.equal(requests, 2);
  } finally {
    m.dynamicDetailClient.defaults.adapter = originalAdapter;
    Object.assign(m.config.application, originalApplication);
  }
});

test("a resolved forward whose post the database cannot save fails", async (t) => {
  const m = await load();
  offline(t, m);
  const { toDynamicCard } = await import("./dynamicCard");
  t.mock.method(console, "error", () => {});
  t.mock.method(m.db, "saveDynamic", async () => {
    throw Object.assign(new Error("disk full"), { code: "53100" });
  });
  const originalAdapter = m.dynamicDetailClient.defaults.adapter;
  m.dynamicDetailClient.defaults.adapter = async (request) =>
    answer(request, {
      code: 0,
      data: { item: feedItem(request.params.id, "DYNAMIC_TYPE_AV", "BV1x") },
    });
  const service = new m.DetailsService({ lookupCookieJar: new CookieJar() });
  const processed = t.mock.method(service, "processVideoById", async () => ({
    video: null,
    relatedVideos: [],
  }));
  try {
    const card = toDynamicCard(forwardItem("1401", "1402"));
    assert.ok(card);
    const result = await service.processVideo(card);
    assert.equal(result.databaseFailure, true);
    assert.equal(processed.mock.callCount(), 0);
  } finally {
    m.dynamicDetailClient.defaults.adapter = originalAdapter;
  }
});

test("a refused forward lookup pauses only lookups, never the tracker", async (t) => {
  const m = await load();
  offline(t, m);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.join(" "));
  });
  const stateManager = new m.StateManager(join(directory, "state_7.json"));
  stateManager.updateTicket("ticket", Date.now() / 1000 + 30 * 86400);
  let nextId = 2000;
  const feedClient = axios.create({
    adapter: async (request) => {
      const id = nextId++;
      return answer(request, {
        code: 0,
        data: {
          items: [forwardItem(String(id), String(id + 5000))],
          offset: "next",
          has_more: false,
        },
      });
    },
  });
  const jar = new CookieJar();
  setSession(jar, "account-session");
  const tracker = new m.DynamicTracker({
    uid: "7",
    stateManager,
    dynamicClient: feedClient,
    cookieJar: jar,
  } as unknown as ConstructorParameters<typeof m.DynamicTracker>[0]);
  const resolved: Array<string | number> = [];
  t.mock.method(
    Reflect.get(tracker, "detailsService"),
    "processVideoById",
    async (id: string | number) => {
      resolved.push(id);
      return { video: null, relatedVideos: [] };
    },
  );

  const lookupCodes: number[] = [];
  let lookups = 0;
  const originalAdapter = m.dynamicDetailClient.defaults.adapter;
  m.dynamicDetailClient.defaults.adapter = async (request) => {
    lookups++;
    const code = lookupCodes.shift();
    assert.notEqual(code, undefined, "unexpected lookup during the pause");
    assert.equal(request.headers.get("Cookie"), "SESSDATA=account-session");
    return answer(request, {
      code,
      message: code === 0 ? "0" : "-352",
      data:
        code === 0
          ? { item: feedItem(request.params.id, "DYNAMIC_TYPE_AV", "BV1ok") }
          : undefined,
    });
  };
  const check = () =>
    Reflect.apply(
      Reflect.get(tracker, "checkDynamics"),
      tracker,
      [],
    ) as Promise<boolean>;
  const lastWarning = () => warnings[warnings.length - 1] ?? "";
  const trackerPaused = () => Reflect.get(tracker, "pausedUntil") !== 0;

  try {
    const t0 = Date.now();
    lookupCodes.push(-352);
    assert.equal(await check(), true);
    assert.equal(trackerPaused(), false);
    assert.match(
      lastWarning(),
      new RegExp(
        `refused with code -352; pausing forward lookups for 4h until ${new Date(t0 + 4 * HOUR).toISOString()}`,
      ),
    );

    // During the pause the tracker keeps checking and skips lookups.
    t.mock.timers.tick(4 * HOUR - 1);
    assert.equal(await check(), true);
    assert.match(
      lastWarning(),
      /Forward lookups are paused until .*; leaving forward 2001 unresolved/,
    );

    // Refused again once the pause is over: the next pause is 24h.
    t.mock.timers.tick(1);
    lookupCodes.push(-352);
    assert.equal(await check(), true);
    assert.match(lastWarning(), /pausing forward lookups for 24h/);

    t.mock.timers.tick(24 * HOUR);
    lookupCodes.push(0);
    assert.equal(await check(), true);
    assert.deepEqual(resolved, ["BV1ok"]);

    // A success resets the wait to 4h.
    lookupCodes.push(-101);
    assert.equal(await check(), true);
    assert.match(
      lastWarning(),
      /refused with code -101; pausing forward lookups for 4h/,
    );
    assert.equal(lookups, 4);
    assert.equal(trackerPaused(), false);
    assert.equal(Reflect.get(tracker, "riskControlPauses"), 0);
  } finally {
    m.dynamicDetailClient.defaults.adapter = originalAdapter;
  }
});
