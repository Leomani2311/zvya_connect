// Checks the static export in apps/web/out before it is uploaded to S3.
//   node scripts/check-export.mjs               after a local build
//   node scripts/check-export.mjs --production  before a deploy: also requires NEXT_PUBLIC_API_URL
//                                               to be https and no localhost API URL in the bundle
// Every page route must reach its HTML file through the CloudFront viewer-request function.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadViewerRequest } from "./viewer-request.mjs";

const OUT = fileURLToPath(new URL("../out", import.meta.url));
const APP = fileURLToPath(new URL("../src/app", import.meta.url));
const production = process.argv.includes("--production");
const problems = [];

if (!existsSync(OUT)) { console.error("No export found. Run: pnpm --filter @zyva/web build"); process.exit(1); }

function walk(dir) {
  return readdirSync(dir).flatMap((name) => { const p = join(dir, name); return statSync(p).isDirectory() ? walk(p) : [p]; });
}

// 1. Every page in src/app has a route; every route reaches an existing HTML file.
const handler = loadViewerRequest();
const routes = walk(APP).filter((f) => /[\\/]page\.tsx$/.test(f)).map((f) => {
  const dir = relative(APP, f).split(sep).slice(0, -1);
  if (dir.some((part) => part.startsWith("["))) problems.push(`dynamic route cannot be exported: ${relative(APP, f)}`);
  return "/" + dir.filter((part) => !part.startsWith("(")).join("/");
});
for (const route of routes) {
  const result = handler({ request: { uri: route, querystring: {}, headers: {} } });
  if (result.statusCode) { problems.push(`${route} is redirected (${result.statusCode}); it should be served`); continue; }
  if (!existsSync(join(OUT, result.uri))) problems.push(`${route} -> ${result.uri} does not exist in out/`);
}
if (!existsSync(join(OUT, "404.html"))) problems.push("out/404.html is missing (CloudFront error page)");

// 2. Hashed assets exist (they get the long cache).
if (!existsSync(join(OUT, "_next", "static"))) problems.push("out/_next/static is missing");

// 3. Production builds must call the real API over https.
if (production) {
  const url = process.env.NEXT_PUBLIC_API_URL ?? "";
  if (!/^https:\/\/[^/]+\/api\/v1$/.test(url)) problems.push(`NEXT_PUBLIC_API_URL must be https://<api host>/api/v1, got "${url}"`);
  if (/\.cloudfront\.net/i.test(url)) problems.push("NEXT_PUBLIC_API_URL must be your own api domain, not *.cloudfront.net");
  const leaking = walk(join(OUT, "_next")).filter((f) => f.endsWith(".js") && readFileSync(f, "utf8").includes("localhost:4000"));
  if (leaking.length) problems.push(`${leaking.length} bundle file(s) still point at http://localhost:4000: the build did not get NEXT_PUBLIC_API_URL`);
  if (url && !walk(join(OUT, "_next")).some((f) => f.endsWith(".js") && readFileSync(f, "utf8").includes(url))) problems.push(`no bundle contains ${url}`);
  const demo = walk(join(OUT, "_next")).some((f) => f.endsWith(".js") && readFileSync(f, "utf8").includes("ZyvaDemo!2026"));
  if (demo) problems.push("the demo password is in the bundle; NEXT_PUBLIC_DEMO_LOGIN_ENABLED must not be true in production");
}

if (problems.length) {
  console.error(`Export check failed (${problems.length}):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`Export check passed: ${routes.length} routes reach their HTML file${production ? "; production API URL is set" : ""}.`);
