import "server-only";
// Server-only: reads the shipped asset policy for the Settings screen (read-only display).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePolicy, type PolicyInfo } from "./policy";

const REL = "target/conf/policy.conf";

export function readShippedPolicy(): PolicyInfo {
  const path = join(process.cwd(), "..", ...REL.split("/"));
  if (!existsSync(path)) return { source: REL, values: {}, error: "not found" };
  try {
    return { source: REL, values: parsePolicy(readFileSync(path, "utf8")) };
  } catch (e) {
    return { source: REL, values: {}, error: (e as Error).message };
  }
}
