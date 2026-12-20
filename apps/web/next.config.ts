import type { NextConfig } from "next";

// Static export: the web app is plain files served from S3 through CloudFront (docs/DEPLOY_WEB.md).
// trailingSlash stays false so existing links (/login, /verify-email?token=…) keep working; the
// CloudFront viewer-request function maps /login to /login.html.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: "export",
  trailingSlash: false,
  // Always defined, so a build without the flag removes the demo-login buttons (and the demo
  // password) from the bundle instead of leaving a runtime lookup. Checked by check-export --production.
  env: { NEXT_PUBLIC_DEMO_LOGIN_ENABLED: process.env.NEXT_PUBLIC_DEMO_LOGIN_ENABLED === "true" ? "true" : "false" },
};
export default nextConfig;
