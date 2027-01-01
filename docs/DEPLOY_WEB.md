# Web app on S3 + CloudFront

The web app (`apps/web`) is a Next.js **static export**: plain HTML, JavaScript and CSS files in
`apps/web/out`, served from a private S3 bucket through CloudFront. There is no Node server for the
web app. `infra/terraform/modules/web` creates these resources (docs/TERRAFORM.md); this document is
the specification they follow and the deploy procedure.

## Domains and cookies

| Host | Serves | Example |
|---|---|---|
| `app.<domain>` | CloudFront → private S3 bucket (this document) | `https://app.example.com` |
| `api.<domain>` | The API, behind an Application Load Balancer (docs/TERRAFORM.md, "Ingress decision") | `https://api.example.com/api/v1` |

The web app and the API **must be sibling subdomains of one registrable domain**. The session cookie
(`zyva_session`) is `httpOnly`, `Secure`, `SameSite=Lax` and host-only on the API host. Browsers
send a `SameSite=Lax` cookie on the app's `fetch` calls only when both hosts are the same *site*
(`example.com`). A `*.cloudfront.net` address is its own site (it is on the Public Suffix List), so
sign-in would appear to succeed and every next request would be signed out. Use your own domain for
authenticated use; the `*.cloudfront.net` address is for smoke tests only.

API settings for production (checked at start-up; the API refuses to start otherwise):
- `WEB_ORIGIN=https://app.<domain>`: https, origin only (no path or trailing slash), not
  `*.cloudfront.net`. CORS allows exactly this origin, with credentials. Emailed links (verify,
  reset, invitation) use it too.
- `NODE_ENV=production`, which makes the cookie `Secure`.

## Build

```bash
cp apps/web/.env.production.example apps/web/.env.production   # then set the real API URL
NEXT_PUBLIC_API_URL=https://api.<domain>/api/v1 pnpm --filter @zyva/web build
NEXT_PUBLIC_API_URL=https://api.<domain>/api/v1 pnpm --filter @zyva/web exec node scripts/check-export.mjs --production
```

`NEXT_PUBLIC_*` values are compiled into the JavaScript, so each environment (staging, production)
needs its own build. Never put a secret in them. The export check fails the deploy when:
- a page route does not reach its HTML file through the CloudFront function;
- the API URL is missing, not https, a `*.cloudfront.net` address, or `localhost` is still in the
  bundle;
- the demo login (and its password) is in the bundle.

## URLs: how pages are found

The export is built with `trailingSlash: false`, so `/login` is the file `login.html`. S3 behind
Origin Access Control has no "index document", so a **CloudFront Function** on viewer-request
(`infra/cloudfront/web-viewer-request.js`, runtime `cloudfront-js-2.0`) maps the URL to the file:

| Request | Served |
|---|---|
| `/` | `/index.html` (forwards to `/dashboard` in the browser) |
| `/login`, `/login/` | `/login.html` (query strings such as `?token=` are kept) |
| `/customers/view?id=<id>` | `/customers/view.html` |
| `/_next/static/…`, `*.txt`, any path with a file extension | unchanged |
| `/customers/<uuid>` (old link) | **301** to `/customers/view?id=<uuid>` |
| `/capture/<uuid>` (old link, printed QR codes, iframes already embedded on clinic sites) | **301** to `/capture?key=<uuid>` |

**Why query-string pages.** A static export cannot generate a page per customer or per clinic, so
the two runtime-ID routes became one page each that reads the ID from the query string. The other
option, a placeholder page plus a CloudFront rewrite that keeps `/customers/<id>` in the address bar,
would need the page to parse its own path and a rewrite that `next dev` does not have. The query
string works the same locally and in production. The redirects keep old links working.
`pnpm --filter @zyva/web test` tests the function. `check-export.mjs` runs every page route through
it against the real build.

Missing files: CloudFront returns S3's `403` (no `ListBucket` permission, deliberately) or `404`.
Both custom error responses serve `/404.html` with status **404** and a 10-second error-caching TTL.
There is no "send everything to index.html" fallback: every page is a real file, and a fallback
would turn typos into 200 responses. The API is on its own host, so API paths never reach this
distribution.

## S3 bucket

- Name: for example `zyva-web-<env>-<account-id>`, in `ap-south-1`.
- Block Public Access: all four settings on. Object Ownership: bucket owner enforced (no ACLs).
- Default encryption SSE-S3. Versioning on, with a lifecycle rule expiring noncurrent versions after
  30 days, so you can roll back a bad upload.
- Bucket policy: CloudFront only, through Origin Access Control, for this one distribution:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "CloudFrontReadOnly",
    "Effect": "Allow",
    "Principal": { "Service": "cloudfront.amazonaws.com" },
    "Action": "s3:GetObject",
    "Resource": "arn:aws:s3:::zyva-web-<env>-<account-id>/*",
    "Condition": { "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::<account-id>:distribution/<distribution-id>" } }
  }]
}
```

## CloudFront distribution

| Setting | Value |
|---|---|
| Origin | The bucket's REST endpoint (not the website endpoint), Origin Access Control: sign requests always |
| Alternate domain | `app.<domain>`; ACM certificate **in us-east-1** (CloudFront requires that region) |
| Viewer protocol | Redirect HTTP to HTTPS; minimum TLS `TLSv1.2_2021`; HTTP/2 and HTTP/3 |
| Price class | `PriceClass_200` (includes India edge locations; `PriceClass_100` does not) |
| Compression | On (gzip and Brotli) |
| Default root object | Leave empty; the function handles `/` |
| WAF | Optional for the static site: it holds no data. Spend the WAF budget on the API (Phase 5) |
| Logging | Standard logs to a log bucket with a 90-day lifecycle, or off for the pilot |

Cache behaviours (all: GET/HEAD only, managed cache policy `CachingOptimized`, which follows the
`Cache-Control` sent by S3):

| Path pattern | Function | Response headers policy |
|---|---|---|
| `/_next/static/*` | none (files are requested by exact name) | `zyva-web-strict` |
| `/capture*` | `web-viewer-request` | `zyva-web-embeddable` |
| Default (`*`) | `web-viewer-request` | `zyva-web-strict` |

Caching is set per object when uploading:
- `/_next/static/*`: `public, max-age=31536000, immutable`. File names contain a content hash.
- Everything else (HTML, `.txt` page data, `404.html`): `no-cache`. Browsers revalidate on every
  visit, so a deploy shows up straight away.

## Security headers

`next.config` headers do not apply to a static export, so CloudFront sends them.

**`zyva-web-strict`** (every page except the enquiry form):

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline' https://sdk.cashfree.com;
  style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self';
  connect-src 'self' https://api.<domain> https://sdk.cashfree.com https://api.cashfree.com https://sandbox.cashfree.com;
  frame-src https://*.cashfree.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://*.cashfree.com;
  object-src 'none'; upgrade-insecure-requests
Strict-Transport-Security: max-age=63072000; includeSubDomains   (+ preload when hsts_preload = true)
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
Cross-Origin-Opener-Policy: same-origin
```

**`zyva-web-embeddable`** (`/capture*`): the same, except `frame-ancestors https:` instead of `'none'`,
and **no** `X-Frame-Options`. Lead capture settings give clinics an `<iframe>` snippet for their own
websites; `frame-ancestors 'none'` would break every embedded form. The page holds no session data
(public form, no cookie).

**Cashfree (Plan & billing).** The checkout loads `https://sdk.cashfree.com/js/v3/cashfree.js`
only when someone pays, then sends the browser to Cashfree's payment page, which returns to
`/settings/billing?order=…`. The Cashfree entries above allow that script, its API calls, its frames
and the redirect. They come from Cashfree's documentation and have **not yet been checked against a
real sandbox checkout**: before switching payments on, pay once in sandbox on the deployed site with
the browser console open and add anything the policy reports as blocked. Cashfree also requires the
site's domain to be whitelisted in its dashboard.

**Why `script-src 'unsafe-inline'`.** Measured on the export: every page carries 7 inline
`<script>` blocks (Next.js page data), so `script-src 'self'` stops the app from starting. Nonces
need a server to render each response, which a static export does not have. Hashes were measured
too: 77 distinct inline scripts across the pages, 4,235 characters of hashes, all of which change with
every build. That is beyond the CSP length a CloudFront response headers policy accepts, and it would
need a policy update on every deploy. The remaining defences against
script injection:
- React escapes all output, and there is no `dangerouslySetInnerHTML`.
- User-supplied links (privacy notice) must be `https://`.
- `connect-src` limits where a script could send data, `object-src 'none'` and `base-uri 'self'` block
  the other common injection routes, and the session cookie is `httpOnly`.

Revisit this if the app moves to server rendering.

`includeSubDomains` in HSTS applies to every subdomain of the domain. `preload` is off by default
(Terraform variable `hsts_preload`): turn it on, and submit to hstspreload.org, only when every
subdomain is https-only for good.

## Deploy

Assumes the AWS CLI is signed in with a role that can write to the bucket and create invalidations
(Phase 6 uses GitHub OIDC for this).

```bash
BUCKET=zyva-web-<env>-<account-id>
DIST=<distribution-id>
cd apps/web/out

# 1. Hashed assets first, so new HTML never points at files that are not there yet.
#    No --delete: users on the previous version still load the old hashed files.
aws s3 sync _next/static "s3://$BUCKET/_next/static" \
  --cache-control "public, max-age=31536000, immutable"

# 2. Everything else, with revalidation, deleting pages that no longer exist.
aws s3 sync . "s3://$BUCKET" --exclude "_next/static/*" --delete \
  --cache-control "no-cache"

# 3. Clear CloudFront's copies of the HTML (one wildcard path counts as one invalidation).
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/*"
```

Old hashed assets stay in the bucket. Remove ones older than a few releases from time to time, or
with a lifecycle rule on the `_next/static/` prefix (for example 90 days).

Rollback: rebuild and deploy the previous commit. Faster for a bad upload: restore the previous
object versions in S3 (versioning is on), then invalidate again.

## After a deploy: check by hand

1. `https://app.<domain>/login`: sign in → the dashboard loads, and the browser's network tab shows
   API calls returning 200 with the cookie sent.
2. Refresh on a deep page (`/settings/security`, `/customers/view?id=<id>`) → still signed in, same
   page.
3. Sign out → `/login`; the back button does not show data.
4. An old link `https://app.<domain>/customers/<id>` → 301 to the view page.
5. Lead capture: open the form link, then the iframe snippet in a test page on another site → it
   displays and submits.
6. `curl -sI https://app.<domain>/login` shows the headers above, and
   `curl -sI https://app.<domain>/capture` shows `frame-ancestors https:` without `X-Frame-Options`.
7. `curl -sI https://app.<domain>/no-such-page` → 404 with the 404 page.
