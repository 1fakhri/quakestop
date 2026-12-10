// P1: the bridge merges corpus/out/places.json into the corpus list; anything unchecked falls back.
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusDetail, listCorpus, loadPlaces } from "../corpus.ts";

function corpus(places?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "qs-places-"));
  mkdirSync(join(dir, "out", "hero"), { recursive: true });
  const ev = (id: string, extra: Record<string, unknown> = {}) => ({
    event_id: id, origin_time: "2019-07-06T03:19:53.040Z", mag: 7.1, lat: 35.7695, lon: -117.5993,
    site: { name: "Ridgecrest", lat: 35.62, lon: -117.67 }, expected: "stop", class: "local_stop", site_mode: "fixed", n_samples: 15000,
    stations: [{ net: "CI", sta: "SRT", dist_km: 16.1, site_dist_km: 10.8 }, { net: "CI", sta: "LRL", dist_km: 33.0, site_dist_km: 15.6 }],
    ...extra,
  });
  writeFileSync(join(dir, "out", "hero", "manifest.json"), JSON.stringify({ events: [ev("hero-a"), ev("hero-b"), ev("hero-c"), ev("hero-d")] }));
  if (places !== undefined) writeFileSync(join(dir, "out", "places.json"), typeof places === "string" ? places : JSON.stringify(places));
  return dir;
}

describe("places merge", () => {
  it("adds the catalogue place and its source to each event that has a valid one", () => {
    const dir = corpus({
      "hero-a": { place: "Ridgecrest Earthquake Sequence", source_url: "https://earthquake.usgs.gov/fdsnws/event/1/query?eventid=ci38457511&format=geojson", retrieved: "2026-12-10" },
      "hero-b": { place: "x\u0007y", source_url: "https://example.org/q" },                  // control character: dropped
      "hero-c": { place: "Somewhere", source_url: "http://insecure.example/q" },             // not https: dropped
      "hero-d": { place: "y".repeat(97), source_url: "https://example.org/q" },             // too long: dropped
      "../etc": { place: "Nope", source_url: "https://example.org/q" },
    });
    const list = listCorpus(dir);
    const a = list.find((e) => e.id === "hero-a")!;
    expect(a.place).toBe("Ridgecrest Earthquake Sequence");
    expect(a.place_source_url).toMatch(/^https:\/\/earthquake\.usgs\.gov\//);
    expect(a.place_retrieved).toBe("2026-12-10");
    for (const id of ["hero-b", "hero-c", "hero-d"]) expect(list.find((e) => e.id === id)!.place).toBeUndefined();
    expect(loadPlaces(dir).size).toBe(1);
    expect(corpusDetail(dir, "hero-a")!.place).toBe("Ridgecrest Earthquake Sequence");
  });

  it("no file or a broken file: no places, the titles fall back", () => {
    expect(listCorpus(corpus()).every((e) => e.place === undefined)).toBe(true);
    expect(listCorpus(corpus("{not json")).every((e) => e.place === undefined)).toBe(true);
    expect(listCorpus(corpus([1, 2])).every((e) => e.place === undefined)).toBe(true);
  });

  it("names the site station and its epicentral distance; citations carry each station's distance to the site", () => {
    const dir = corpus();
    const a = listCorpus(dir).find((e) => e.id === "hero-a")!;
    expect(a.site_station).toBe("CI.SRT");
    expect(a.site_station_km).toBe(16.1);
    expect(corpusDetail(dir, "hero-a")!.citations.map((c) => [c.station, c.site_dist_km])).toEqual([["CI.SRT", 10.8], ["CI.LRL", 15.6]]);
  });
});

describe("magnitude type and catalogue (UI gate 2, N10)", () => {
  it("takes them only as the manifest states them, never retyped", async () => {
    const { magMeta } = await import("../corpus.ts");
    // the Cianjur hero: a manual entry whose note names the type beside this event's own value
    expect(magMeta({ mag: 5.49, catalog: "manual: origin time/Mw from task brief (GEOFON, 2022-11-21 06:21:11 UTC, Mw 5.49); epicentre approximate" })).toEqual({ mag_type: "Mw", mag_catalog: "GEOFON" });
    // a catalogue name and no type: the catalogue only
    expect(magMeta({ mag: 7.1, catalog: "SCEDC" })).toEqual({ mag_catalog: "SCEDC" });
    // an explicit mag_type wins; a type beside another value is not this event's
    expect(magMeta({ mag: 6.4, mag_type: "Ml", catalog: "SCEDC" })).toEqual({ mag_type: "Ml", mag_catalog: "SCEDC" });
    expect(magMeta({ mag: 5.2, catalog: "manual: (GEOFON, Mw 5.49)" })).toEqual({ mag_catalog: "GEOFON" });
    expect(magMeta({})).toEqual({});
  });
});

describe("places merge: KL-4 display-spoofing characters", () => {
  it("drops a place with a C1 control or a bidi / format character, keeps ordinary non-ASCII", () => {
    const bad = [0x80, 0x85, 0x9f, 0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
    const places: Record<string, unknown> = {};
    for (const cp of bad) places[`hero-${cp.toString(16)}`] = { place: `Ab${String.fromCharCode(cp)}cd`, source_url: "https://example.org/q" };
    places["hero-bom-edge"] = { place: "\ufeffEdge", source_url: "https://example.org/q" };   // trim() would hide it
    places["hero-ok"] = { place: "S\u00e3o Paulo \u6771\u4eac", source_url: "https://example.org/q" };
    const dir = corpus(places);
    const got = loadPlaces(dir);
    expect([...got.keys()]).toEqual(["hero-ok"]);
  });
});
