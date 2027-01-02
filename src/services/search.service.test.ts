import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import { searchClient, webInterfaceClient } from "../api/client";
import { config } from "../config";
import { Database } from "../database";
import { VideoSearch } from "./search.service";

const original = {
  keywords: config.search.keywords,
  proxy: config.bilibili.apiProxyUrl,
  wait: config.application.apiWaitTime,
};

let processed: Set<string>;
let pages: Map<number, unknown[]>;
let requested: number[];
let lookups: string[];
/** Answers to give before a page is answered properly. */
let degraded: number;

const now = () => Math.floor(Date.now() / 1000);
const video = (aid: number, age = 60) => ({
  aid,
  bvid: `BV${aid}`,
  pubdate: now() - age,
});
/** A full page of videos that are all stored already. */
const storedPage = (first: number) =>
  Array.from({ length: 50 }, (_, i) => {
    processed.add(`aid:${first + i}`);
    return video(first + i);
  });

beforeEach(() => {
  processed = new Set();
  pages = new Map();
  requested = [];
  lookups = [];
  degraded = 0;
  config.search.keywords = ["洛天依"];
  config.bilibili.apiProxyUrl = "http://proxy.invalid";
  config.application.apiWaitTime = 0;
  mock.method(searchClient, "get", async (_url: string, request: unknown) => {
    const { page } = (request as { params: { page: number } }).params;
    requested.push(page);
    if (degraded > 0) {
      degraded--;
      return {
        data: { code: 0, data: { pagesize: 20, result: [video(999)] } },
      };
    }
    return {
      data: {
        code: 0,
        data: { pagesize: 50, result: pages.get(page) ?? [] },
      },
    };
  });
  // Detail lookups answer "not found", so no video passes.
  mock.method(
    webInterfaceClient,
    "get",
    async (_url: string, request: unknown) => {
      lookups.push((request as { params: { bvid: string } }).params.bvid);
      return { data: { code: -404 } };
    },
  );
  mock.method(
    Database.getInstance(),
    "getProcessedVideoIds",
    async () => processed,
  );
  mock.method(
    Database.getInstance(),
    "markVideoProcessedWithCollectionState",
    async () => assert.fail("a rejected video must not be stored"),
  );
});

afterEach(() => {
  mock.restoreAll();
  config.search.keywords = original.keywords;
  config.bilibili.apiProxyUrl = original.proxy;
  config.application.apiWaitTime = original.wait;
});

test("asks again for a page that was answered degraded", async () => {
  degraded = 2;
  pages.set(1, [video(1)]);
  await new VideoSearch().runRound();
  assert.deepEqual(requested, [1, 1, 1]);
  assert.deepEqual(lookups, ["BV1"]);
});

test("walks the lookback once, then stops at a page with nothing new", async () => {
  pages.set(1, storedPage(100));
  pages.set(2, [...storedPage(200).slice(0, 49), video(2, 2 * 86400)]);
  const videos = new VideoSearch();
  await videos.runRound();
  assert.deepEqual(requested, [1, 2]);
  requested = [];
  await videos.runRound();
  assert.deepEqual(requested, [1]);
  assert.deepEqual(lookups, []);
});

test("neither stores nor refetches a video the rules turned down", async () => {
  pages.set(1, [video(1)]);
  const videos = new VideoSearch();
  await videos.runRound();
  await videos.runRound();
  assert.deepEqual(lookups, ["BV1"]);
});
