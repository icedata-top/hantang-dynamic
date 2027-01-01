import { z } from "zod";
import type { BiliToViewItem } from "../../types/bilibili/toview";
import type { CompleteVideoMinuteTuple } from "../../types/models/minute";

const safeAid = z.number().int().safe().positive();
const counter = z.number().int().min(0).max(2_147_483_647);
const pidV2 = z.number().int().positive().max(2_147_483_647);
const tidV2 = z.number().int().positive().max(2_147_483_647);

const toViewItemSchema = z.object({
  aid: safeAid,
  pid_v2: z.unknown().optional(),
  tidv2: z.unknown().optional(),
  stat: z.object({
    aid: safeAid,
    coin: counter,
    favorite: counter,
    danmaku: counter,
    view: counter,
    reply: counter,
    share: counter,
    like: counter,
  }),
});

/** What makes an item a list member, whatever its counters are. */
const toViewMemberSchema = z.object({ aid: safeAid });

const toViewResponseSchema = z.object({
  code: z.number().int(),
  message: z.string().optional(),
  ttl: z.number().int().optional(),
  data: z
    .object({
      count: z.number().int().nonnegative(),
      list: z.array(z.unknown()),
    })
    .optional(),
});

export interface ToViewValidationResult {
  complete: boolean;
  samples: CompleteVideoMinuteTuple[];
  /**
   * On the list, without usable counters. A video uploaded a few hours ago can
   * come with `stat.aid` 0.
   */
  unsampledAids: bigint[];
  invalidItemCount: number;
  invalidPidV2Count: number;
  pidV2Metadata: Array<{ aid: bigint; pidV2: number }>;
  tidV2Metadata: Array<{ aid: bigint; tidV2: number }>;
  responseCode: number | null;
}

function toSample(
  item: BiliToViewItem,
  sampledAt: Date,
): CompleteVideoMinuteTuple {
  return {
    aid: BigInt(item.aid),
    time: sampledAt,
    coin: item.stat.coin,
    favorite: item.stat.favorite,
    danmaku: item.stat.danmaku,
    view: item.stat.view,
    reply: item.stat.reply,
    share: item.stat.share,
    like: item.stat.like,
  };
}

export function validateToViewResponse(
  value: unknown,
  sampledAt: Date,
): ToViewValidationResult {
  const responseResult = toViewResponseSchema.safeParse(value);
  if (!responseResult.success) {
    return {
      complete: false,
      samples: [],
      unsampledAids: [],
      invalidItemCount: 1,
      invalidPidV2Count: 0,
      pidV2Metadata: [],
      tidV2Metadata: [],
      responseCode: null,
    };
  }

  const response = responseResult.data;
  if (response.code !== 0 || !response.data) {
    return {
      complete: false,
      samples: [],
      unsampledAids: [],
      invalidItemCount: 0,
      invalidPidV2Count: 0,
      pidV2Metadata: [],
      tidV2Metadata: [],
      responseCode: response.code,
    };
  }

  const samples: CompleteVideoMinuteTuple[] = [];
  const unsampledAids: bigint[] = [];
  const pidV2Metadata: Array<{ aid: bigint; pidV2: number }> = [];
  const tidV2Metadata: Array<{ aid: bigint; tidV2: number }> = [];
  const seenAids = new Set<number>();
  let invalidItemCount = 0;
  let invalidPidV2Count = 0;

  for (const valueItem of response.data.list) {
    const member = toViewMemberSchema.safeParse(valueItem);
    if (!member.success || seenAids.has(member.data.aid)) {
      invalidItemCount += 1;
      continue;
    }
    seenAids.add(member.data.aid);

    const itemResult = toViewItemSchema.safeParse(valueItem);
    if (
      !itemResult.success ||
      itemResult.data.aid !== itemResult.data.stat.aid
    ) {
      unsampledAids.push(BigInt(member.data.aid));
      continue;
    }

    samples.push(toSample(itemResult.data, sampledAt));

    const parsedTidV2 = tidV2.safeParse(itemResult.data.tidv2);
    if (parsedTidV2.success) {
      tidV2Metadata.push({
        aid: BigInt(itemResult.data.aid),
        tidV2: parsedTidV2.data,
      });
    }

    const pidV2Value = itemResult.data.pid_v2;
    if (pidV2Value == null) {
      continue;
    }

    const parsedPidV2 = pidV2.safeParse(pidV2Value);
    if (parsedPidV2.success) {
      pidV2Metadata.push({
        aid: BigInt(itemResult.data.aid),
        pidV2: parsedPidV2.data,
      });
    } else {
      invalidPidV2Count += 1;
    }
  }

  return {
    complete:
      invalidItemCount === 0 &&
      response.data.count === response.data.list.length,
    samples,
    unsampledAids,
    invalidItemCount,
    invalidPidV2Count,
    pidV2Metadata,
    tidV2Metadata,
    responseCode: response.code,
  };
}
