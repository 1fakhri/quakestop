// Mirror of the @theme tokens in app/globals.css, for canvas drawing (build/design-direction.md).
export const T = {
  page: "#0c0d0f",
  panel: "#15171a",
  raised: "#1c1f23",
  hairline: "rgba(255,255,255,0.08)",
  divider: "rgba(255,255,255,0.06)",
  ink: "#ededee",
  ink2: "#a9abb2",
  ink3: "#8e919a",
  inkOff: "#5a5e67",
  controlBorder: "#6b6f78",
  warning: "#fbb315",
  critical: "#dc3c3d",
  good: "#0aac23",
  serious: "#f18a59",
  /** station series: fixed to the station (hello order), never to rank */
  series: ["#338ced", "#e76624", "#00a888"] as const,
  segWave: "#6b6f78",
  segLink: "#8a8d96",
  segVote: "#a9abb2",
} as const;
