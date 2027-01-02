import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Pool } from "pg";
import {
  isAccountAuthError,
  isRiskControlError,
  RISK_CONTROL_FIRST_PAUSE_MS,
  RISK_CONTROL_REPEAT_PAUSE_MS,
} from "../api/client";
import {
  FOLLOW_LIMIT_REACHED,
  fetchFollowingCount,
  fetchFollowingList,
  followUsers,
} from "../api/relation";
import { config } from "../config";
import { type AccountContext, loadAccounts } from "../core/account";
import {
  findCandidateUploaders,
  findStoredAids,
  findUploaderProfiles,
  findUploads,
  type StoredVideoRow,
} from "../database/followCandidates";
import { chineseVsingerVideo } from "../utils/chineseVsinger";
import { parseNetscapeCookieFile } from "../utils/cookieFile";
import { sleep } from "../utils/datetime";
import {
  assignToAccounts,
  type CatalogueRecord,
  MIN_FANS,
  type RankedUploader,
  rankUploaders,
  type Uploader,
  type UploaderVideo,
} from "../utils/followRanking";
import { logger } from "../utils/logger";
import { classifyVocalSynth } from "../utils/vocalSynth";

/**
 * Plans which uploaders the accounts marked `enable_follow_management` should
 * follow, and follows them. It never unfollows.
 *
 *   --follow plan  [--history uploads.jsonl] [--database-url URL]
 *   --follow apply
 *
 * `--limit` is the number of followings each account is filled up to (4000),
 * `--dir` where the plan and its progress are kept (data/follow).
 */

const BATCH_SIZE = 50;
/** The base wait between batches that `--relation` uses. */
const BATCH_WAIT_MS = 40_000;
const QUERY_CHUNK = 500;

interface Plan {
  createdAt: string;
  limit: number;
  accounts: Array<{ uid: string; mids: string[] }>;
}

/** One line of the `--history` file: an upload an outside catalogue lists. */
interface CatalogueUpload {
  aid: number;
  mid: number;
  pubdate: number;
  title: string;
  tag: string;
  description: string;
  /** False when the video was no longer public when the catalogue looked. */
  alive: boolean;
  name?: string;
  fans?: number;
}

function chunks<T>(list: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < list.length; i += size) {
    result.push(list.slice(i, i + size));
  }
  return result;
}

/** The whole following list of an account, which must match bilibili's count. */
async function followingsOf(account: AccountContext): Promise<Set<string>> {
  const count = await fetchFollowingCount(account.uid, account.relationClient);
  const list = await fetchFollowingList(
    account.uid,
    true,
    account.relationClient,
  );
  if (list.length <= count - BATCH_SIZE) {
    throw new Error(
      `uid=${account.uid} follows ${count} accounts but only ${list.length} could be listed`,
    );
  }
  return new Set(list.map((entry) => entry.mid.toString()));
}

const toVideo = (row: StoredVideoRow): UploaderVideo => ({
  pubdate: row.pubdate === null ? null : Number(row.pubdate),
  collected: row.collected,
  evidence:
    row.title === null && row.tag === null
      ? null
      : chineseVsingerVideo({
          title: row.title,
          tag: row.tag,
          description: row.description,
          label:
            row.is_song === null
              ? null
              : {
                  isSong: row.is_song,
                  isVirtualSinger: row.is_virtual_singer,
                  isChineseVirtualSingerSong:
                    row.is_chinese_virtual_singer_song,
                },
        }),
});

interface Catalogue {
  uploads: Map<string, CatalogueUpload[]>;
  records: Map<string, CatalogueRecord>;
  /** Wanted uploads this database has never seen. */
  missing: Set<string>;
  baseMissShare: number;
  months: number;
}

/**
 * Compare an outside catalogue with the database. "Wanted" are the public
 * uploads the collection rules accept; "missed" those of them that reached
 * neither video table.
 */
async function readCatalogue(
  pool: Pool,
  path: string | undefined,
): Promise<Catalogue> {
  const catalogue: Catalogue = {
    uploads: new Map(),
    records: new Map(),
    missing: new Set(),
    baseMissShare: 0,
    months: 1,
  };
  if (!path) return catalogue;

  const uploads: CatalogueUpload[] = readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const stored = new Set<string>();
  for (const part of chunks(uploads, 5000)) {
    for (const aid of await findStoredAids(
      pool,
      part.map((upload) => String(upload.aid)),
    )) {
      stored.add(aid);
    }
  }

  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  let wanted = 0;
  for (const upload of uploads) {
    first = Math.min(first, upload.pubdate);
    last = Math.max(last, upload.pubdate);
    const mid = String(upload.mid);
    const list = catalogue.uploads.get(mid) ?? [];
    list.push(upload);
    catalogue.uploads.set(mid, list);
    if (!upload.alive) continue;
    if (classifyVocalSynth({ ...upload, type_id: 0 }) !== "accept") continue;
    const record = catalogue.records.get(mid) ?? { wanted: 0, missed: 0 };
    record.wanted++;
    wanted++;
    if (!stored.has(String(upload.aid))) {
      record.missed++;
      catalogue.missing.add(String(upload.aid));
    }
    catalogue.records.set(mid, record);
  }
  catalogue.baseMissShare = wanted ? catalogue.missing.size / wanted : 0;
  catalogue.months = Math.max(1, (last - first) / (30.4 * 86400));
  logger.info(
    `Catalogue: ${uploads.length} uploads over ${catalogue.months.toFixed(1)} months, ${wanted} wanted, ${catalogue.missing.size} of them never stored (${(catalogue.baseMissShare * 100).toFixed(1)}%)`,
  );
  return catalogue;
}

/** Uploaders that pass the first cut, with everything known about them. */
async function loadUploaders(
  pool: Pool,
  catalogue: Catalogue,
): Promise<Uploader[]> {
  const catalogueVideos = new Map<string, Map<string, UploaderVideo>>();
  for (const [mid, uploads] of catalogue.uploads) {
    const videos = new Map<string, UploaderVideo>();
    for (const upload of uploads) {
      if (!upload.alive) continue;
      videos.set(String(upload.aid), {
        pubdate: upload.pubdate,
        collected: false,
        evidence: chineseVsingerVideo(upload),
      });
    }
    catalogueVideos.set(mid, videos);
  }

  const candidates = new Set(await findCandidateUploaders(pool));
  logger.info(`Candidates from video_static: ${candidates.size}`);
  for (const [mid, videos] of catalogueVideos) {
    const chinese = [...videos.values()].filter((v) => v.evidence !== null);
    if (chinese.length >= 2) candidates.add(mid);
  }
  logger.info(`Candidates with the catalogue: ${candidates.size}`);

  const uploaders: Uploader[] = [];
  let done = 0;
  for (const mids of chunks([...candidates], QUERY_CHUNK)) {
    const profiles = await findUploaderProfiles(pool, mids);
    const batch = new Map<string, Uploader>();
    for (const mid of mids) {
      const listed = catalogue.uploads.get(mid)?.[0];
      const profile = profiles.get(mid);
      batch.set(mid, {
        mid,
        name: profile?.name || listed?.name || "",
        fans: profile?.fans || listed?.fans || 0,
        videos: [],
        catalogue: catalogue.records.get(mid),
      });
    }
    // Uploaders without enough fans are counted but their videos not read.
    const wanted = [...batch.values()]
      .filter((uploader) => uploader.fans > MIN_FANS)
      .map((uploader) => uploader.mid);
    const seen = new Set<string>();
    for (const row of await findUploads(pool, wanted)) {
      seen.add(row.aid);
      if (row.deleted) continue;
      batch.get(row.user_id)?.videos.push(toVideo(row));
    }
    for (const mid of wanted) {
      for (const [aid, video] of catalogueVideos.get(mid) ?? []) {
        if (!seen.has(aid)) batch.get(mid)?.videos.push(video);
      }
    }
    uploaders.push(...batch.values());
    done += mids.length;
    logger.info(`Read uploads of ${done}/${candidates.size} uploaders`);
  }
  return uploaders;
}

const TSV_HEADER =
  "mid\tname\tfans\tuploads\tchinese\tshare\trecent_share\tmonthly\tmiss_share\tgain\n";
const tsvLine = (u: RankedUploader) =>
  [
    u.mid,
    u.name.replace(/[\t\r\n]/g, " "),
    u.fans,
    u.total,
    u.chinese,
    u.share.toFixed(2),
    u.recentShare.toFixed(2),
    u.monthly.toFixed(2),
    u.missShare.toFixed(3),
    u.gain.toFixed(3),
  ].join("\t");

async function plan(
  directory: string,
  limit: number,
  databaseUrl: string,
  historyPath: string | undefined,
): Promise<void> {
  const accounts = loadAccounts();
  const managed = accounts.filter((account) => account.enableFollowManagement);
  if (managed.length === 0) {
    throw new Error("No account has enable_follow_management = true");
  }

  const followed = new Set<string>();
  const rooms: Array<{ uid: string; room: number }> = [];
  for (const account of accounts) {
    const followings = await followingsOf(account);
    for (const mid of followings) followed.add(mid);
    logger.info(`uid=${account.uid} follows ${followings.size}`);
    if (account.enableFollowManagement) {
      rooms.push({
        uid: account.uid,
        room: Math.max(0, limit - followings.size),
      });
    }
  }
  // Nobody should be told to follow one of our own accounts.
  for (const account of accounts) followed.add(account.uid);

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 10_000,
    options: `-c search_path="${config.database.schema}" -c default_transaction_read_only=on`,
  });
  let ranked: ReturnType<typeof rankUploaders>;
  try {
    const catalogue = await readCatalogue(pool, historyPath);
    ranked = rankUploaders(await loadUploaders(pool, catalogue), {
      followed,
      baseMissShare: catalogue.baseMissShare,
      catalogueMonths: catalogue.months,
      now: Math.floor(Date.now() / 1000),
    });
  } finally {
    await pool.end();
  }

  const assigned = assignToAccounts(ranked.list, rooms);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "ranked.tsv"),
    TSV_HEADER + ranked.list.map((u) => `${tsvLine(u)}\n`).join(""),
  );
  for (const [uid, list] of assigned) {
    writeFileSync(
      join(directory, `follow-${uid}.tsv`),
      TSV_HEADER + list.map((u) => `${tsvLine(u)}\n`).join(""),
    );
  }
  const saved: Plan = {
    createdAt: new Date().toISOString(),
    limit,
    accounts: [...assigned].map(([uid, list]) => ({
      uid,
      mids: list.map((u) => u.mid),
    })),
  };
  writeFileSync(join(directory, "plan.json"), JSON.stringify(saved));

  logger.info(`Funnel: ${JSON.stringify(ranked.funnel)}`);
  for (const { uid, room } of rooms) {
    const list = assigned.get(uid) ?? [];
    const sum = (pick: (u: RankedUploader) => number) =>
      list.reduce((total, u) => total + pick(u), 0).toFixed(0);
    logger.info(
      `uid=${uid}: room ${room}, to follow ${list.length}, about ${sum((u) => u.monthly)} uploads a month, ${sum((u) => u.gain)} of them expected to be missed otherwise`,
    );
  }
}

/** Mids of one account that an earlier run could not follow. */
function readFailed(path: string): Set<string> {
  if (!existsSync(path)) return new Set();
  return new Set(readFileSync(path, "utf-8").split("\n").filter(Boolean));
}

async function applyAccount(
  account: AccountContext,
  accounts: AccountContext[],
  mids: string[],
  limit: number,
  failedPath: string,
): Promise<void> {
  const label = `uid=${account.uid}`;
  const csrf =
    account.cookieFilePath &&
    parseNetscapeCookieFile(account.cookieFilePath).find(
      (cookie) => cookie.name === "bili_jct",
    )?.value;
  if (!csrf) throw new Error(`${label}: no bili_jct cookie`);
  const failed = readFailed(failedPath);
  let pauses = 0;

  // The following lists are the record of what has been done, so a run that
  // was interrupted just starts again.
  const remaining = async () => {
    const followed = new Set<string>();
    let own = 0;
    for (const each of accounts) {
      const followings = await followingsOf(each);
      for (const mid of followings) followed.add(mid);
      if (each === account) own = followings.size;
    }
    const todo = mids.filter((mid) => !followed.has(mid) && !failed.has(mid));
    return todo.slice(0, Math.max(0, limit - own));
  };

  let todo: string[] | undefined;
  while (true) {
    try {
      todo ??= await remaining();
      if (todo.length === 0) break;
      const batch = todo.slice(0, BATCH_SIZE);
      const result = await followUsers(account.relationClient, csrf, batch);
      if (result.code === FOLLOW_LIMIT_REACHED) {
        logger.warn(`${label}: bilibili's following limit is reached`);
        return;
      }
      if (result.code !== 0 || result.failedMids.length === batch.length) {
        logger.error(
          `${label}: every follow of a batch was refused (code ${result.code} ${result.message}); stopping`,
        );
        process.exitCode = 1;
        return;
      }
      for (const mid of result.failedMids) {
        failed.add(mid);
        appendFileSync(failedPath, `${mid}\n`);
      }
      pauses = 0;
      todo = todo.slice(batch.length);
      logger.info(
        `${label}: followed ${batch.length - result.failedMids.length}/${batch.length}, ${todo.length} left`,
      );
      if (todo.length > 0) await sleep(BATCH_WAIT_MS * (0.5 + Math.random()));
    } catch (error) {
      if (isRiskControlError(error)) {
        const wait =
          pauses++ === 0
            ? RISK_CONTROL_FIRST_PAUSE_MS
            : RISK_CONTROL_REPEAT_PAUSE_MS;
        logger.warn(`${label}: risk control, going on in ${wait / 3600_000} h`);
        await sleep(wait);
        todo = undefined;
        continue;
      }
      if (!isAccountAuthError(error)) throw error;
      logger.error(`${label}: ${error.message}; stopping`);
      process.exitCode = 1;
      return;
    }
  }
  logger.info(`${label}: nothing left to follow`);
}

async function apply(directory: string): Promise<void> {
  const saved: Plan = JSON.parse(
    readFileSync(join(directory, "plan.json"), "utf-8"),
  );
  const accounts = loadAccounts();
  await Promise.all(
    saved.accounts.map(({ uid, mids }) => {
      const account = accounts.find((each) => each.uid === uid);
      if (!account?.enableFollowManagement) {
        logger.warn(`uid=${uid} is not marked for follow management; skipped`);
        return Promise.resolve();
      }
      return applyAccount(
        account,
        accounts,
        mids,
        saved.limit,
        join(directory, `failed-${uid}.txt`),
      );
    }),
  );
}

export async function runFollow(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "data/follow" },
      limit: { type: "string", default: "4000" },
      history: { type: "string" },
      "database-url": { type: "string" },
    },
  });
  if (positionals[0] === "plan") {
    await plan(
      values.dir,
      Number(values.limit),
      values["database-url"] ?? config.database.url,
      values.history,
    );
  } else if (positionals[0] === "apply") {
    await apply(values.dir);
  } else {
    throw new Error("Use --follow plan or --follow apply");
  }
}
