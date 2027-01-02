import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ConfigTomlParseError, loadConfigToml } from "./migrate-whitelist";
import {
  applicationSchema,
  bilibiliSchema,
  createApplicationConfig,
  createBilibiliConfig,
  createDatabaseConfig,
  createExportConfig,
  createMetricsConfig,
  createMinuteConfig,
  createNotificationsConfig,
  createProcessingConfig,
  createRepairConfig,
  createSearchConfig,
  createServerConfig,
  createSubtitleConfig,
  createWhitelistConfig,
  databaseSchema,
  exportSchema,
  metricsSchema,
  minuteSchema,
  notificationsSchema,
  processingSchema,
  repairSchema,
  searchSchema,
  serverSchema,
  subtitleSchema,
  whitelistSchema,
} from "./schemas";

const configPath = resolve(process.cwd(), "config.toml");
let tomlData: unknown = {};
if (existsSync(configPath)) {
  try {
    tomlData = loadConfigToml(configPath);
  } catch (error) {
    if (!(error instanceof ConfigTomlParseError)) throw error;
    console.warn(
      "Warning: config.toml not found or invalid. Using environment variables as fallback.",
    );
    console.warn("Actual error:", error.cause);
  }
}

// Helper function to get configuration value from TOML or environment variable
function getConfigValue(
  tomlPath: string[],
  envKey: string,
  // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
  defaultValue?: any,
  // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
): any {
  try {
    // Try to get value from TOML first
    // biome-ignore lint/suspicious/noExplicitAny: Config values from TOML/env are inherently untyped and validated by zod
    let value: any = tomlData;
    for (const key of tomlPath) {
      if (value && typeof value === "object" && key in value) {
        value = (value as Record<string, unknown>)[key];
      } else {
        value = undefined;
        break;
      }
    }

    // If found in TOML and not empty string, return it
    if (value !== undefined && value !== "") {
      return value;
    }
  } catch (_e) {
    // Ignore TOML parsing errors for individual values
  }

  // Fallback to environment variable
  const envValue = process.env[envKey];
  if (envValue !== undefined && envValue !== "") {
    return envValue;
  }

  // Return default value
  return defaultValue;
}

const configSchema = z.object({
  bilibili: bilibiliSchema,
  application: applicationSchema,
  database: databaseSchema,
  minute: minuteSchema,
  processing: processingSchema,
  export: exportSchema,
  metrics: metricsSchema,
  repair: repairSchema,
  search: searchSchema,
  server: serverSchema,
  subtitle: subtitleSchema,
  notifications: notificationsSchema,
  whitelist: whitelistSchema,
});

export const config = configSchema.parse({
  bilibili: createBilibiliConfig(getConfigValue),
  application: createApplicationConfig(getConfigValue),
  database: createDatabaseConfig(getConfigValue),
  minute: createMinuteConfig(getConfigValue),
  processing: createProcessingConfig(getConfigValue),
  export: createExportConfig(getConfigValue),
  metrics: createMetricsConfig(getConfigValue),
  repair: createRepairConfig(getConfigValue),
  search: createSearchConfig(getConfigValue),
  server: createServerConfig(getConfigValue),
  subtitle: createSubtitleConfig(getConfigValue),
  notifications: createNotificationsConfig(getConfigValue),
  whitelist: createWhitelistConfig(getConfigValue),
});
