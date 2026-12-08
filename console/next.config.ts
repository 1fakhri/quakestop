import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // no generated AGENTS.md / upgrade notes in the repo
  agentRules: false,
  devIndicators: false,
  experimental: { agentUpgrade: false },
  // The bridge, dev tools and tests are not part of the Next app.
  outputFileTracingExcludes: { "*": ["bridge/**", "dev/**", "fixtures/**"] },
};

export default config;
