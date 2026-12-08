import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The bridge, dev tools and tests are not part of the Next app.
  outputFileTracingExcludes: { "*": ["bridge/**", "dev/**", "fixtures/**"] },
};

export default config;
