import { config } from "../../config";
import { exportsTotal } from "../../metrics/registry";
import { type ExportedVideo, saveToMysql } from "./mysql";

export async function exportData(data: ExportedVideo[]) {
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
    const mysqlResult = await saveToMysql(data);
    exportsTotal.inc({
      target: "mysql",
      result: mysqlResult ? "success" : "error",
    });
    results.push({ type: "mysql", success: mysqlResult });
  }

  return results;
}
