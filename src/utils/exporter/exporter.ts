import { config } from "../../config";
import { exportsTotal } from "../../metrics/registry";
import { classifyVocalSynth } from "../vocalSynth";
import { type ExportedVideo, saveToMysql } from "./mysql";

/**
 * Write the videos about vocal synthesis, and uncertain ones, to the export
 * targets. Returns no results when no video is left to write.
 */
export async function exportData(data: ExportedVideo[]) {
  const wanted = data.filter((v) => classifyVocalSynth(v) !== "reject");
  if (wanted.length === 0) return [];
  const results = [];

  // MySQL export
  if (
    config.export.mysql.enabled &&
    config.export.mysql.host &&
    config.export.mysql.port &&
    config.export.mysql.username &&
    config.export.mysql.password &&
    config.export.mysql.table
  ) {
    const mysqlResult = await saveToMysql(wanted);
    exportsTotal.inc({
      target: "mysql",
      result: mysqlResult ? "success" : "error",
    });
    results.push({ type: "mysql", success: mysqlResult });
  }

  return results;
}
