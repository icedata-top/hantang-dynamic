import { z } from "zod";
import { numberListValue } from "./whitelist";

// Content processing features and filtering
export const processingSchema = z.object({
  features: z.object({
    enableTagFetch: z.coerce.boolean().default(false),
    enableUserRelation: z.coerce.boolean().default(false),
    enableDeduplication: z.coerce.boolean().default(true),
    enableRecommendation: z.coerce.boolean().default(false),
    maxRecommendationDepth: z.coerce.number().default(1),
    enableRelatedExpansion: z.coerce.boolean().default(false),
    maxRelatedExpansionDepth: z.coerce.number().default(1),
  }),
  filtering: z.object({
    contentBlacklist: z.array(z.string()).default([]),
    contentBlacklistUnlessSingerNamed: z.array(z.string()).default([]),
    traceRequiredTidV2: z.array(z.number().int()).default([]),
    traceRequiredTypeIds: z.array(z.number().int()).default([]),
  }),
});

export type ProcessingConfig = z.infer<typeof processingSchema>;

export function createProcessingConfig(
  getConfigValue: (
    tomlPath: string[],
    envKey: string,
    // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
    defaultValue?: any,
    // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
  ) => any,
): ProcessingConfig {
  const legacyEnableRecommendation = getConfigValue(
    ["processing", "features", "enable_recommendation"],
    "ENABLE_RECOMMENDATION",
  );
  const legacyMaxRecommendationDepth = getConfigValue(
    ["processing", "features", "max_recommendation_depth"],
    "MAX_RECOMMENDATION_DEPTH",
  );
  const contentBlacklist = getConfigValue(
    ["processing", "filtering", "content_blacklist"],
    "CONTENT_BLACK_LIST",
    [],
  );
  const contentBlacklistUnlessSingerNamed = getConfigValue(
    ["processing", "filtering", "content_blacklist_unless_singer_named"],
    "CONTENT_BLACK_LIST_UNLESS_SINGER_NAMED",
    [],
  );

  return {
    features: {
      enableTagFetch: getConfigValue(
        ["processing", "features", "enable_tag_fetch"],
        "ENABLE_TAG_FETCH",
        false,
      ),
      enableUserRelation: getConfigValue(
        ["processing", "features", "enable_user_relation"],
        "ENABLE_USER_RELATION",
        false,
      ),
      enableDeduplication: getConfigValue(
        ["processing", "features", "enable_deduplication"],
        "ENABLE_DEDUPLICATION",
        true,
      ),
      enableRecommendation: legacyEnableRecommendation ?? false,
      maxRecommendationDepth: legacyMaxRecommendationDepth ?? 1,
      enableRelatedExpansion:
        getConfigValue(
          ["processing", "features", "enable_related_expansion"],
          "ENABLE_RELATED_EXPANSION",
        ) ??
        legacyEnableRecommendation ??
        false,
      maxRelatedExpansionDepth:
        getConfigValue(
          ["processing", "features", "max_related_expansion_depth"],
          "MAX_RELATED_EXPANSION_DEPTH",
        ) ??
        legacyMaxRecommendationDepth ??
        1,
    },
    filtering: {
      contentBlacklist:
        typeof contentBlacklist === "string"
          ? contentBlacklist.split(",").map((entry) => entry.trim())
          : contentBlacklist,
      contentBlacklistUnlessSingerNamed:
        typeof contentBlacklistUnlessSingerNamed === "string"
          ? contentBlacklistUnlessSingerNamed
              .split(",")
              .map((entry) => entry.trim())
          : contentBlacklistUnlessSingerNamed,
      traceRequiredTidV2: numberListValue(
        getConfigValue(
          ["processing", "filtering", "trace_required_tid_v2"],
          "TRACE_REQUIRED_TID_V2_LIST",
          [],
        ),
      ) as number[],
      traceRequiredTypeIds: numberListValue(
        getConfigValue(
          ["processing", "filtering", "trace_required_type_ids"],
          "TRACE_REQUIRED_TYPE_ID_LIST",
          [],
        ),
      ) as number[],
    },
  };
}
