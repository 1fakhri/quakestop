// W2: the network behind an event (Cianjur: three GEOFON stations, the nearest 90.7 km from the site).
import { describe, expect, it } from "vitest";
import { labelReason, networkOf, noVoteReason } from "../network";
import type { EventWaves } from "../types";

const CIANJUR: EventWaves = {
  event_id: "ev-1", corpus_id: "hero-cianjur-20221121", site: "Cianjur", expected: "no_stop", site_mmi: 1.51, site_station: "GE.BBJI",
  stations: [
    { station: "GE.BBJI", net: "GE", sta: "BBJI", dist_km: 95.6, site_dist_km: 90.7 },
    { station: "GE.SMRI", net: "GE", sta: "SMRI", dist_km: 375.4, site_dist_km: 365.6 },
    { station: "GE.UGM", net: "GE", sta: "UGM", dist_km: 401.4, site_dist_km: 392.6 },
  ],
};

describe("network", () => {
  it("Cianjur: none within 50 km, nearest 90.7 km, one station triggered: sparse, and the vote never formed", () => {
    const net = networkOf(CIANJUR, [{ station: "GE.BBJI", rel: 0 }, { station: "GE.BBJI", rel: 3.73 }], 2)!;
    expect(net).toMatchObject({ n: 3, near: 0, nearestKm: 90.7, triggered: 1, voteK: 2, sparse: true });
    expect(net.stations.map((s) => [s.station, s.rel])).toEqual([["GE.BBJI", 0], ["GE.SMRI", undefined], ["GE.UGM", undefined]]);
    expect(noVoteReason(net, 3)).toBe("Only 1 of 3 stations triggered, and the vote needs 2 within 3 s, so the detector never voted.");
  });

  it("a dense network near the site is not sparse and has no no-vote reason once k stations triggered", () => {
    const w: EventWaves = { ...CIANJUR, stations: CIANJUR.stations.map((s, i) => ({ ...s, site_dist_km: [10.8, 15.6, 20][i] })) };
    const net = networkOf(w, [{ station: "GE.BBJI", rel: 0 }, { station: "GE.UGM", rel: 1.2 }], 2)!;
    expect(net.sparse).toBe(false);
    expect(net.near).toBe(3);
    expect(noVoteReason(net, 3)).toBeUndefined();
    expect(networkOf(null, [], 2)).toBeNull();
  });

  it("explains a no-stop label from the site station, and says when that station is far from the site", () => {
    expect(labelReason(CIANJUR, 4)).toBe(
      "The label is no stop: the site’s station, GE.BBJI (90.7 km from Cianjur), recorded shaking of MMI 1.5, below the stop threshold of MMI 4.0. " +
        "That describes shaking at the station, not in Cianjur itself, which no station in this recording covers.",
    );
    const napa: EventWaves = { ...CIANJUR, site: "Oakland", site_mmi: 2.84, site_station: "NC.CYB", stations: [{ station: "NC.CYB", net: "NC", sta: "CYB", site_dist_km: 8.1 }] };
    expect(labelReason(napa, 4)).toBe("The label is no stop: the site’s station, NC.CYB (8.1 km from Oakland), recorded shaking of MMI 2.8, below the stop threshold of MMI 4.0.");
    expect(labelReason({ ...CIANJUR, expected: "stop" }, 4)).toBeUndefined();
  });
});
