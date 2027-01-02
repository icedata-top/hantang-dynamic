import { randomInt, randomUUID } from "node:crypto";
import { config } from "../config";
import { sleep } from "../utils/datetime";
import { type RequestConfig, searchClient } from "./client";

export interface SearchVideo {
  aid: number;
  bvid: string;
  pubdate: number;
}

interface SearchResponse {
  code: number;
  data?: { pagesize?: number; result?: SearchVideo[] };
}

export const SEARCH_PAGE_SIZE = 50;
/** Requests for one page before giving it up. */
const ATTEMPTS = 8;
/** HTTP status and codes with which bilibili refuses a search. */
const REFUSALS: unknown[] = [412, -412, -352];

/** Bilibili's risk control refused the search. */
export class SearchRefusedError extends Error {}

function isRefusal(error: unknown): boolean {
  const { status, code } = (error ?? {}) as {
    status?: unknown;
    code?: unknown;
  };
  return REFUSALS.includes(status) || REFUSALS.includes(code);
}

/** A new anonymous visitor id; search answers worse without one. */
function visitorCookie(): string {
  const serial = String(randomInt(100_000)).padStart(5, "0");
  return `buvid3=${randomUUID().toUpperCase()}${serial}infoc`;
}

/**
 * One page of a keyword's videos, newest first.
 *
 * About a third of the answers are degraded: code 0, but 20 videos ranked by
 * relevance, whatever the order and page size asked for. Those and refused
 * requests are asked again, through the proxy from another address. Resolves
 * `undefined` when every answer was degraded.
 *
 * @throws SearchRefusedError when bilibili keeps refusing, at once without a
 * proxy, as asking again from the same address only prolongs the refusal.
 */
export async function searchNewestVideos(
  keyword: string,
  page: number,
): Promise<SearchVideo[] | undefined> {
  let refused = false;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(config.application.apiWaitTime);
    try {
      const { data } = await searchClient.get<SearchResponse>("/search/type", {
        params: {
          search_type: "video",
          keyword,
          order: "pubdate",
          page,
          page_size: SEARCH_PAGE_SIZE,
        },
        headers: {
          Cookie: visitorCookie(),
          Referer: "https://www.bilibili.com/",
        },
        metadata: {
          silent: true,
          expectedApiCodes: REFUSALS as number[],
        },
        rawApiErrors: true,
      } as unknown as RequestConfig);
      refused = false;
      if (data.data?.pagesize === SEARCH_PAGE_SIZE) {
        return (data.data.result ?? []).map(({ aid, bvid, pubdate }) => ({
          aid,
          bvid,
          pubdate,
        }));
      }
    } catch (error) {
      if (!isRefusal(error)) throw error;
      refused = true;
      if (!config.bilibili.apiProxyUrl) break;
    }
  }
  if (refused) {
    throw new SearchRefusedError(`Search for ${keyword} was refused`);
  }
  return undefined;
}
