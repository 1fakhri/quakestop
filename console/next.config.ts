import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  // scripts/stage-review.ts builds into its own directory, so a concurrent `pnpm build` (scripts/smoke.sh) can't
  // replace the build its server is serving
  distDir: process.env.QS_NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  // no generated AGENTS.md / upgrade notes in the repo
  agentRules: false,
  devIndicators: false,
  experimental: { agentUpgrade: false },
  // The bridge, dev tools and tests are not part of the Next app.
  outputFileTracingExcludes: { "*": ["bridge/**", "dev/**", "fixtures/**"] },
  // M3 (security gate 1): the console is never framed (the bridge sends the same two headers)
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
};

export default config;
