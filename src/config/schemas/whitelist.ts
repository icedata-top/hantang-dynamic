import { z } from "zod";

const numberList = z.array(z.number());

export const legacyWhitelistPaths = [
  ["processing.filtering.type_id_whitelist", "whitelist.video.type_ids"],
  [
    "processing.filtering.copyright_whitelist",
    "whitelist.video.copyright_types",
  ],
  [
    "processing.filtering.content_whitelist",
    "whitelist.video.content_keywords",
  ],
  ["processing.filtering.pid_v2_whitelist", "whitelist.recommendation.pid_v2"],
] as const;

export const whitelistSchema = z.object({
  video: z.object({
    typeIds: numberList.default([]),
    tidV2: numberList.default([]),
    copyrightTypes: numberList.default([]),
    contentKeywords: z.array(z.string().trim().min(1)).default([]),
  }),
  recommendation: z.object({
    pidV2: z.array(z.number().int().positive()).default([]),
  }),
});

export type WhitelistConfig = z.infer<typeof whitelistSchema>;

type ConfigValue = (
  tomlPath: string[],
  envKey: string,
  // biome-ignore lint/suspicious/noExplicitAny: TOML/env values are validated by zod
  defaultValue?: any,
  // biome-ignore lint/suspicious/noExplicitAny: TOML/env values are validated by zod
) => any;

function listValue(value: unknown): unknown {
  return typeof value === "string"
    ? value.split(",").map((entry) => entry.trim())
    : value;
}

export function numberListValue(value: unknown): unknown {
  const entries = listValue(value);
  return Array.isArray(entries) && typeof value === "string"
    ? entries.map((entry) => (entry === "" ? Number.NaN : Number(entry)))
    : entries;
}

export function createWhitelistConfig(
  getConfigValue: ConfigValue,
): WhitelistConfig {
  return whitelistSchema.parse({
    video: {
      typeIds: numberListValue(
        getConfigValue(
          ["whitelist", "video", "type_ids"],
          "TYPE_ID_WHITE_LIST",
          [],
        ),
      ),
      tidV2: numberListValue(
        getConfigValue(
          ["whitelist", "video", "tid_v2"],
          "TID_V2_WHITE_LIST",
          [],
        ),
      ),
      copyrightTypes: numberListValue(
        getConfigValue(
          ["whitelist", "video", "copyright_types"],
          "COPYRIGHT_WHITE_LIST",
          [],
        ),
      ),
      contentKeywords: listValue(
        getConfigValue(
          ["whitelist", "video", "content_keywords"],
          "CONTENT_WHITE_LIST",
          [],
        ),
      ),
    },
    recommendation: {
      pidV2: numberListValue(
        getConfigValue(
          ["whitelist", "recommendation", "pid_v2"],
          "UPDATE_INFO_PID_V2_WHITELIST",
          [],
        ),
      ),
    },
  });
}
