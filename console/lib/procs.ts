// The supervisor's process table as shipped (docs/procs-conf.md), parsed from target/conf/procs.conf for display:
// each process's role and restart policy (a `process` line carries neither), and the drill globals.
// These are the shipped values; the deployed /data/quakestop/procs.conf may differ, and the screen says so.
export interface ProcConf {
  name: string;
  role: string;
  restart: "always" | "never";
  optional: boolean;
  asset?: string;
}
export interface ProcsInfo {
  /** repo-relative path of the file the values came from */
  source: string;
  procs: ProcConf[];
  drill_event?: string;
  drill_asset?: string;
  drill_duration_s?: number;
  error?: string;
}

const NAME_RE = /^[A-Za-z0-9_.-]{1,31}$/;
const ROLES = ["statusd", "asset", "forecaster", "station_rm", "detector", "replayer", "hog", "other"];

/** procs.conf syntax: `key=value` globals, `proc field=value ... [args=rest]` entries, `#` comments. Bad lines are skipped. */
export function parseProcs(text: string): Omit<ProcsInfo, "source"> {
  const out: Omit<ProcsInfo, "source"> = { procs: [] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("proc ")) {
      const body = line.slice(5);
      const cut = body.search(/(^|\s)args=/);
      const f: Record<string, string> = {};
      for (const tok of (cut >= 0 ? body.slice(0, cut) : body).split(/\s+/)) {
        const i = tok.indexOf("=");
        if (i > 0) f[tok.slice(0, i)] = tok.slice(i + 1);
      }
      if (!f.name || !NAME_RE.test(f.name) || !ROLES.includes(f.role)) continue;
      const runOnce = f.role === "replayer" || f.role === "hog";
      out.procs.push({
        name: f.name,
        role: f.role,
        restart: f.restart === "never" || (runOnce && f.restart !== "always") ? "never" : "always",
        optional: f.optional === "1",
        ...(f.asset && /^[A-Za-z0-9_-]{1,31}$/.test(f.asset) ? { asset: f.asset } : {}),
      });
      continue;
    }
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k === "drill_event" && /^[a-z0-9_-]{1,64}$/.test(v)) out.drill_event = v;
    else if (k === "drill_asset" && /^[A-Za-z0-9_-]{1,31}$/.test(v)) out.drill_asset = v;
    else if (k === "drill_duration_s" && /^\d{1,3}$/.test(v)) out.drill_duration_s = Number(v);
  }
  return out;
}

/** docs/procs-conf.md defaults when the file says nothing */
export const DEFAULT_DRILL_EVENT = "hero-ridgecrest-38457511";
export const DEFAULT_DRILL_DURATION_S = 70;
