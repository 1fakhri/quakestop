// Mirror of the @theme tokens in app/globals.css, for canvas drawing (build/design-direction.md).
export const T = {
  page: "#0f1113",
  panel: "#0f1113",
  raised: "#1c2024",
  hairline: "rgba(255,255,255,0.09)",
  divider: "rgba(255,255,255,0.08)",
  ink: "#eceef0",
  ink2: "#c3c8cd",
  ink3: "#b4b9bf",
  inkOff: "#5d636b",
  controlBorder: "#6f767e",
  warning: "#fbb315",
  critical: "#dc3c3d",
  good: "#0aac23",
  serious: "#fbb315",
  /** station series: fixed to the station (hello order), never to rank */
  series: ["#338ced", "#e76624", "#00a888"] as const,
  /** v2: the neutral waveform trace (ruling 3 after taste test 1: neutral until the trigger, colour only on marks) */
  trace: "#c3c8cd",
  track: "#7c838b",
  segWave: "#6b6f78",
  segLink: "#8a8d96",
  segVote: "#a9abb2",
} as const;
