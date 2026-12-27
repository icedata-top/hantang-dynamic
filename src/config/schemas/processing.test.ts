import assert from "node:assert/strict";
import test from "node:test";
import { createProcessingConfig } from "./processing.js";

test("content blacklist keeps TOML precedence and parses environment entries", () => {
  const fromToml = createProcessingConfig((path, envKey) =>
    path.join(".") === "processing.filtering.content_blacklist"
      ? ["skip"]
      : envKey === "CONTENT_BLACK_LIST"
        ? "other, word"
        : undefined,
  );
  assert.deepEqual(fromToml.filtering.contentBlacklist, ["skip"]);
  const fromEnvironment = createProcessingConfig((_path, envKey) =>
    envKey === "CONTENT_BLACK_LIST" ? "other, word" : undefined,
  );
  assert.deepEqual(fromEnvironment.filtering.contentBlacklist, [
    "other",
    "word",
  ]);
});

test("trace zone lists parse from TOML or environment and default to empty", () => {
  const unset = createProcessingConfig((_path, _key, fallback) => fallback);
  assert.deepEqual(unset.filtering.traceRequiredTidV2, []);
  assert.deepEqual(unset.filtering.traceRequiredTypeIds, []);
  const fromEnvironment = createProcessingConfig((_path, envKey) =>
    envKey === "TRACE_REQUIRED_TID_V2_LIST"
      ? "2016, 2037"
      : envKey === "TRACE_REQUIRED_TYPE_ID_LIST"
        ? "28"
        : undefined,
  );
  assert.deepEqual(fromEnvironment.filtering.traceRequiredTidV2, [2016, 2037]);
  assert.deepEqual(fromEnvironment.filtering.traceRequiredTypeIds, [28]);
});
