// P2: the dev fake target's line comes from target/conf/line.conf.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseLineConf, parsePolicy, POLICY_DEFAULT } from "../dev/line-conf.ts";
import { ASSETS, INITIAL, LINE } from "../dev/line-def.ts";

const here = dirname(fileURLToPath(import.meta.url));

describe("line.conf loader", () => {
  it("reads the shipped line: 6 stations, Harbour to Ridgeway, the CEN equipment and two trains", () => {
    expect(LINE.name).toBe("Ridgeway Line");
    expect(LINE.stations.map((s) => s.id)).toEqual(["HBR", "OLD", "CEN", "UNI", "APR", "RDG"]);
    expect(LINE.stations.at(-1)).toEqual({ id: "RDG", name: "Ridgeway", km: 11.6 });
    expect(ASSETS).toEqual([
      { id: "T1", kind: "train" },
      { id: "T2", kind: "train" },
      { id: "E-CEN", kind: "elevator", station: "CEN" },
      { id: "X-CEN", kind: "escalator", station: "CEN" },
      { id: "D-CEN", kind: "doors", station: "CEN" },
    ]);
    expect(INITIAL.trains).toEqual([
      { id: "T1", pos_km: 3.05, dir: 1, speed_kmh: 80 },
      { id: "T2", pos_km: 6.2, dir: -1, speed_kmh: 80 },
    ]);
    expect(INITIAL.elevators["E-CEN"]).toEqual({ height_m: 2.6, dir: 1 });
  });

  it("the committed dev fixture was built for that line", () => {
    const header = JSON.parse(readFileSync(join(here, "..", "fixtures", "dev-ridgecrest.jsonl"), "utf8").split("\n", 1)[0]);
    expect(header.line).toEqual(LINE);
    expect(header.assets).toEqual(ASSETS);
  });

  it("applies defaults: a train at its station's km at cruise speed; an elevator floor= sets its height", () => {
    const c = parseLineConf("station=A,Alpha,0\nstation=B,Beta,3\nasset=T9,train,station=B,dir=-1\nasset=E1,elevator,station=A,floor=2\n", { ...POLICY_DEFAULT, cruise_kmh: 70 });
    expect(c.line).toEqual({ id: "line", name: "Line", stations: [{ id: "A", name: "Alpha", km: 0 }, { id: "B", name: "Beta", km: 3 }] });
    expect(c.initial.trains).toEqual([{ id: "T9", pos_km: 3, dir: -1, speed_kmh: 70 }]);
    expect(c.initial.elevators.E1).toEqual({ height_m: 8, dir: 0 });
    expect(c.assets[0]).toEqual({ id: "T9", kind: "train", station: "B" });
  });

  it("rejects what qs_line_parse rejects, naming the line", () => {
    const base = "station=A,Alpha,0\nstation=B,Beta,3\n";
    expect(() => parseLineConf("station=A,Alpha,0\n")).toThrow(/2 to 16 stations/);
    expect(() => parseLineConf("station=A,Alpha,2\nstation=B,Beta,1\n")).toThrow(/line.conf:2: stations must be in strictly ascending km/);
    expect(() => parseLineConf(base + "asset=X,lift,station=A\n")).toThrow(/line.conf:3: unknown kind/);
    expect(() => parseLineConf(base + "asset=D,doors\n")).toThrow(/doors needs station=/);
    expect(() => parseLineConf(base + "asset=D,doors,station=Z\n")).toThrow(/unknown station Z/);
    expect(() => parseLineConf(base + "asset=T,train,pos_km=9\n")).toThrow(/off the line/);
    expect(() => parseLineConf(base + "asset=X,escalator,station=A,speed_kmh=3\n")).toThrow(/does not apply to escalator/);
    expect(() => parseLineConf(base + "colour=red\n")).toThrow(/unknown key "colour"/);
  });

  it("reads the policy keys the fixture physics use, keeping defaults for the rest", () => {
    expect(parsePolicy("# c\ntrain.stop_decel_ms2=1.2\nelevator.floors=3\n")).toEqual({ ...POLICY_DEFAULT, stop_decel_ms2: 1.2 });
  });
});
