import type { BudgetValues } from "@/components/BudgetBar";
import type { Budget } from "./types";

/** Budget line/event budget -> bar values (worst decision -> command across assets). */
export function budgetValues(b: Budget | undefined): BudgetValues | null {
  if (!b || ![b.wave_s, b.link_ms, b.vote_s].every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const per = b.decide_to_cmd_us ? Object.values(b.decide_to_cmd_us).filter((x) => typeof x === "number" && Number.isFinite(x)) : [];
  const worst = typeof b.worst_us === "number" ? b.worst_us : typeof b.decide_to_cmd_us_worst === "number" ? b.decide_to_cmd_us_worst : per.length ? Math.max(...per) : undefined;
  if (worst === undefined) return null;
  return { wave_s: b.wave_s, link_ms: b.link_ms, vote_s: b.vote_s, decide_to_cmd_us: worst };
}
