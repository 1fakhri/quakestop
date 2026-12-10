// DEV ONLY. The metro line used by the dev fixture and the dev fake target: target/conf/line.conf, the file the
// real statusd reads for hello.line and hello.assets (P2: the twin and its terminals match the real line).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLineConf, type ConfAsset, type ConfElevator, type ConfTrain, type Kind as ConfKind } from "./line-conf.ts";

const confDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "target", "conf");
export const LINE_CONF_PATH = join(confDir, "line.conf");
const conf = loadLineConf(LINE_CONF_PATH, join(confDir, "policy.conf"));

export const LINE = conf.line;
export type Kind = ConfKind;
export const ASSETS: ConfAsset[] = conf.assets;
/** Line state at replay start (and at fake-target boot), from line.conf. Elevator car heights in m. */
export const INITIAL: { trains: ConfTrain[]; elevators: Record<string, ConfElevator> } = conf.initial;
/** The policy.conf values the fixture's synthetic asset physics use. */
export const POLICY = conf.policy;

export const SETTINGS = { vote_k: 2, sta_s: 0.2, lta_s: 10, trigger_ratio: 5, mmi_stop: 4 };

export interface FixtureHeader {
  fixture: string;
  dev_only: true;
  note: string;
  corpus_id: string;
  source: unknown;
  time_fields: string[];
  duration_ms: number;
  origin_ms: number;
  line: typeof LINE;
  assets: typeof ASSETS;
  stations: { id: string; net: string; sta: string }[];
  settings: typeof SETTINGS;
  initial: typeof INITIAL;
}
