import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  outputFileTracingExcludes: { "/*": ["./scratch/**/*"] },
  outputFileTracingIncludes: { "/*": ["./vendor/rea-web/**/*"] },
};

export default nextConfig;
