import { z } from "zod";

const configBoolean = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}, z.boolean());

const keywordList = z.preprocess(
  (value) =>
    typeof value === "string"
      ? value
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean)
      : value,
  z.array(z.string().trim().min(1)),
);

export const searchSchema = z.object({
  enabled: configBoolean.default(false),
  intervalMs: z.coerce.number().int().positive().default(600_000),
  keywords: keywordList.default([
    "洛天依",
    "言和",
    "乐正绫",
    "乐正龙牙",
    "徵羽摩柯",
    "墨清弦",
    "星尘",
    "海伊",
    "赤羽",
    "诗岸",
    "苍穹",
    "永夜",
    "心华",
    "中文VOCALOID",
  ]),
});

export type SearchConfig = z.infer<typeof searchSchema>;

export function createSearchConfig(
  getConfigValue: (
    tomlPath: string[],
    envKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
    defaultValue?: any,
    // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
  ) => any,
): SearchConfig {
  return searchSchema.parse({
    enabled: getConfigValue(["search", "enabled"], "SEARCH_ENABLED"),
    intervalMs: getConfigValue(["search", "interval_ms"], "SEARCH_INTERVAL_MS"),
    keywords: getConfigValue(["search", "keywords"], "SEARCH_KEYWORDS"),
  });
}
