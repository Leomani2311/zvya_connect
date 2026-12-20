/**
 * WEB_ORIGIN is the one browser origin allowed to call the API with cookies (CORS and the Origin
 * check in app.ts) and the base of every emailed link. In production the web app and the API must be
 * sibling subdomains of one registrable domain (app.example.com and api.example.com), so the
 * SameSite=Lax, Secure session cookie is sent. docs/DEPLOY_WEB.md.
 */
export function webOriginProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV !== "production") return null;
  const raw = env.WEB_ORIGIN;
  if (!raw) return "WEB_ORIGIN is required in production (for example https://app.example.com)";
  let url: URL;
  try { url = new URL(raw); } catch { return `WEB_ORIGIN is not a URL: "${raw}"`; }
  if (url.protocol !== "https:") return "WEB_ORIGIN must use https in production (the session cookie is Secure)";
  if (url.origin !== raw) return `WEB_ORIGIN must be an origin only, with no path or trailing slash: use "${url.origin}"`;
  if (/\.cloudfront\.net$/i.test(url.hostname)) return "WEB_ORIGIN must be your own domain, not *.cloudfront.net: the web app and API must share a registrable domain for the session cookie";
  if (url.hostname === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return "WEB_ORIGIN must be a public domain name in production";
  return null;
}
