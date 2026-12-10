import "server-only";
// Server-only: reads the shipped process table (target/conf/procs.conf) for the Processes & drills screen.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseProcs, type ProcsInfo } from "./procs";

const REL = "target/conf/procs.conf";

export function readShippedProcs(): ProcsInfo {
  const path = join(process.cwd(), "..", ...REL.split("/"));
  if (!existsSync(path)) return { source: REL, procs: [], error: "not found" };
  try {
    return { source: REL, ...parseProcs(readFileSync(path, "utf8")) };
  } catch (e) {
    return { source: REL, procs: [], error: (e as Error).message };
  }
}
